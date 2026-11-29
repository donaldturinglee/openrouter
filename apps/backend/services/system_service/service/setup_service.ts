import type {SetupRequest} from '../../../api/dto/setup_request.js';
import type {SetupStatusVo} from '../../../api/vo/setup_response.js';
import type {HybridCache} from '../../../framework/database/hybrid_cache.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {logText} from '../../../framework/i18n/log_text.js';
import {
  hashAccountPassword,
  validateNewAccountPassword,
  type Argon2Params,
  type PasswordHashAlgorithm,
} from '../../../framework/security/passwords.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {
  INITIAL_ROOT_USER_QUOTA,
  createRootUser,
  rootUserExists,
} from '../../user_service/repository/user_repository.js';
import * as optionRepository from '../repository/option_repository.js';
import * as setupRepository from '../repository/setup_repository.js';
import type {OptionCenter} from './option_service.js';

/** Coordinates startup `CheckSetup`, `GET /api/setup`, `POST /api/setup`, and multi-node convergence. */
export class SetupManager {
  private setupCompleted = false;

  constructor(
    private readonly options: {
      version: string;
      optionCenter: OptionCenter;
      setupCache?: HybridCache<boolean>;
      passwordAlgorithm?: PasswordHashAlgorithm;
      argon2Overrides?: Argon2Params;
      onLog?: (message: string) => void;
    },
  ) {}

  /** Returns the current local setup boolean synchronously (used by fast status reads). */
  isSetupCompleteSync(): boolean {
    return this.setupCompleted;
  }

  /**
   * Startup `CheckSetup()`:
   * - Marks setup complete if a row exists in `setups`.
   * - Backfills `setups` if `setups` is empty but a root user already exists in `users`.
   */
  async checkSetupAtStartup(db: DatabaseClient): Promise<boolean> {
    const existing = await setupRepository.findFirstSetup(db);
    if (existing) {
      this.setupCompleted = true;
      await this.writeSetupCache(true);
      this.options.onLog?.(
        logText(
          'system is already initialized at: %s',
          new Date(existing.initializedAt * 1000).toISOString(),
        ),
      );
      return true;
    }

    const hasRoot = await rootUserExists(db);
    if (hasRoot) {
      this.options.onLog?.(
        logText('system is not initialized, but root user exists'),
      );
      const nowSeconds = Math.floor(Date.now() / 1000);
      await setupRepository.insertSetupRecord(db, {
        version: this.options.version,
        initializedAt: nowSeconds,
      });
      this.setupCompleted = true;
      await this.writeSetupCache(true);
      return true;
    }

    this.setupCompleted = false;
    this.options.onLog?.(
      logText('system is not initialized and no root user exists'),
    );
    return false;
  }

  private async writeSetupCache(initialized: boolean): Promise<void> {
    if (!this.options.setupCache) {
      return;
    }
    try {
      await this.options.setupCache.setWithTtl('status', initialized, 60_000);
    } catch {
      // Cache write failure never blocks setup state persistence.
    }
  }

  /**
   * Converges setup state across nodes (`openrouter` enhancement over single-node `constant.Setup`):
   * once local `setupCompleted` flips to `true`, setup is monotonic and never reverts.
   */
  async resolveIsInitialized(db: DatabaseClient): Promise<boolean> {
    if (this.setupCompleted) {
      return true;
    }
    if (this.options.setupCache) {
      try {
        const cached = await this.options.setupCache.get('status');
        if (cached.found && cached.value === true) {
          this.setupCompleted = true;
          return true;
        }
      } catch {
        // Fall through to authoritative database check.
      }
    }
    const existing = await setupRepository.findFirstSetup(db);
    if (existing) {
      this.setupCompleted = true;
      await this.writeSetupCache(true);
      return true;
    }
    return false;
  }

  /** Builds the `GET /api/setup` status payload. */
  async getSetupStatus(db: DatabaseClient): Promise<SetupStatusVo> {
    const initialized = await this.resolveIsInitialized(db);
    if (initialized) {
      return {
        status: true,
        root_init: false,
        database_type: '',
      };
    }

    const hasRoot = await rootUserExists(db);
    return {
      status: false,
      root_init: hasRoot,
      database_type: 'postgres',
    };
  }

  /**
   * Executes first-run initialization (`POST /api/setup`):
   * - Refuses if already initialized.
   * - Validates username (`1..12` UTF-8 bytes) and password (`8..128` code points, matching confirmation) when `!rootExists`.
   * - Atomically inserts the root user (`quota = 100_000_000`), mode options, and `setups` record in one DB transaction.
   */
  async initializeSystem(
    db: DatabaseClient,
    payload: SetupRequest,
  ): Promise<void> {
    const alreadyInitialized = await this.resolveIsInitialized(db);
    if (alreadyInitialized) {
      throw new ResponseError({message: 'The system is already initialized'});
    }

    const hasRoot = await rootUserExists(db);
    let rootCredentials: {username: string; passwordHash: string} | undefined;

    if (!hasRoot) {
      const username = payload.username ?? '';
      if (username.trim() === '') {
        throw new ResponseError({
          message: 'Please enter an administrator username',
        });
      }
      if (Buffer.byteLength(username, 'utf8') > 12) {
        throw new ResponseError({
          message: createMessage(
            'Username must be {{max}} characters or fewer',
            {max: 12},
          ),
        });
      }

      const password = payload.password ?? '';
      const confirmPassword = payload.confirmPassword ?? '';
      if (password !== confirmPassword) {
        throw new ResponseError({message: 'Passwords do not match'});
      }

      const passwordError = validateNewAccountPassword(password);
      if (passwordError) {
        throw new ResponseError({
          message: passwordError,
          includeMessageKey: true,
        });
      }

      const passwordHash = await hashAccountPassword(
        password,
        this.options.passwordAlgorithm ?? 'argon2id',
        this.options.argon2Overrides,
      );
      rootCredentials = {username, passwordHash};
    }

    const selfUse = Boolean(payload.SelfUseModeEnabled);
    const demoSite = Boolean(payload.DemoSiteEnabled);
    const nowSeconds = Math.floor(Date.now() / 1000);

    await db.transaction(async (tx) => {
      // Re-verify inside transaction to defeat concurrent POST /api/setup races.
      const concurrentSetup = await setupRepository.findFirstSetup(tx);
      if (concurrentSetup) {
        throw new ResponseError({message: 'The system is already initialized'});
      }

      if (rootCredentials) {
        try {
          await createRootUser(tx, {
            username: rootCredentials.username,
            passwordHash: rootCredentials.passwordHash,
            quota: INITIAL_ROOT_USER_QUOTA,
            createdAtSeconds: nowSeconds,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new ResponseError({
            message: createMessage(
              'Failed to create the administrator account: {{error}}',
              {error: detail},
            ),
          });
        }
      }

      await optionRepository.upsertOptionsBatch(tx, [
        {key: 'SelfUseModeEnabled', value: selfUse ? 'true' : 'false'},
        {key: 'DemoSiteEnabled', value: demoSite ? 'true' : 'false'},
      ]);

      await setupRepository.insertSetupRecord(tx, {
        version: this.options.version,
        initializedAt: nowSeconds,
      });
    });

    this.options.optionCenter.applyPersistedSetupFlags({
      selfUseModeEnabled: selfUse,
      demoSiteEnabled: demoSite,
    });
    this.setupCompleted = true;
    await this.writeSetupCache(true);
  }
}
