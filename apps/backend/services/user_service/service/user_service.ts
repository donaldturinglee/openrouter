import {and, eq, isNull, lte, sql} from 'drizzle-orm';

import type {
  AdminCreateUserRequestDto,
  AdminManageUserRequestDto,
  AdminUpdateUserRequestDto,
  LoginUserRequestDto,
  RegisterUserRequestDto,
  UpdateSelfRequestDto,
  UpdateUserSettingRequestDto,
} from '../../../api/dto/user_request.js';
import {USER_ROLE} from '../../../api/enums/user_role.js';
import {USER_STATUS} from '../../../api/enums/user_status.js';
import {
  buildAdminUserVo,
  buildSelfUserVo,
  type AdminUserVo,
  type SelfUserVo,
} from '../../../api/vo/user_response.js';
import type {DatabaseClient} from '../../../framework/database/postgresql.js';
import {
  generateVerificationHexCode,
  validateAccountEmailPolicy,
  type EmailService,
} from '../../../framework/email/email_service.js';
import {resolveBackendLanguage} from '../../../framework/i18n/translator.js';
import type {AuthenticatedActor} from '../../../framework/security/auth_middleware.js';
import {
  PasswordEncryptionError,
  type PasswordTransportCrypto,
} from '../../../framework/security/password_transport_crypto.js';
import {
  hashAccountPassword,
  validateNewAccountPassword,
  verifyAccountPassword,
  type Argon2Params,
  type PasswordHashAlgorithm,
} from '../../../framework/security/passwords.js';
import {createMessage} from '../../../framework/web/envelopes.js';
import {ResponseError} from '../../../framework/web/error_handler.js';
import {LogOther, LogType} from '../../relay_service/domain/log.js';
import {insertLogRow} from '../../relay_service/repository/log_repository.js';
import type {OptionCenter} from '../../system_service/service/option_service.js';
import {parseUserSetting, users, type UserSettingJson} from '../domain/user.js';
import {
  MAX_WALLET_QUOTA,
  checkUserExistsOrDeleted,
  ensureEmailAvailableInTx,
  ensureUserAffCode,
  findInviterIdByAffCode,
  findUniqueUserByEmail,
  findUserById,
  findUserByIdForUpdate,
  findUserByIdUnscoped,
  findUserByLoginIdentifier,
  hardDeleteUserAndAuthArtifactsInTx,
  insertUser,
  isEmailAlreadyTaken,
  listUsersPage,
  normalizeEmail,
  searchUsersPage,
  softDeleteUserInTx,
  updateUserLastLoginAt,
} from '../repository/user_repository.js';
import type {AuthCacheManager} from './auth_cache_service.js';
import type {
  AuthSessionService,
  IssuedAuthBundle,
  LoginSessionView,
} from './auth_session_service.js';
import type {AuditLogService} from './audit_log_service.js';
import type {AuthzAndPatService} from './authz_pat_service.js';
import {
  SECURITY_VERIFICATION_SCOPES,
  type MfaPasskeyVerifyService,
} from './mfa_passkey_verify_service.js';

function isValidRole(role: number): boolean {
  return (
    role === USER_ROLE.GUEST ||
    role === USER_ROLE.COMMON ||
    role === USER_ROLE.ADMIN ||
    role === USER_ROLE.ROOT
  );
}

function canManageTargetRole(myRole: number, targetRole: number): boolean {
  return myRole === USER_ROLE.ROOT || myRole > targetRole;
}

function validateHttpUrl(raw: string, requireHttpScheme: boolean): boolean {
  try {
    const parsed = new URL(raw);
    if (requireHttpScheme) {
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    }
    return Boolean(parsed.protocol && parsed.host);
  } catch {
    return false;
  }
}

/**
 * Domain service implementing Phase 1 registration, login, email verification & password reset,
 * self profile / password / settings / deletion, and role-dominant admin user CRUD.
 */
export class UserService {
  private readonly db: DatabaseClient;
  private readonly logDb: DatabaseClient;
  private readonly optionCenter: OptionCenter;
  private readonly authCache: AuthCacheManager;
  private readonly authSession: AuthSessionService;
  private readonly emailService: EmailService;
  private readonly passwordCrypto: PasswordTransportCrypto;
  private readonly passwordHashAlgorithm: PasswordHashAlgorithm;
  private readonly argon2Overrides?: Argon2Params;
  private readonly defaultLanguage: string;
  private readonly nowSeconds: () => number;
  private readonly onLogError?: (message: string) => void;
  private readonly onInvalidateUserTokens?: (userId: number) => Promise<void>;
  private mfaPasskeyService?: MfaPasskeyVerifyService;
  private auditLogService?: AuditLogService;
  private authzPatService?: AuthzAndPatService;

  setPhase8SecurityHooks(hooks: {
    mfaPasskeyService: MfaPasskeyVerifyService;
    auditLogService: AuditLogService;
    authzPatService: AuthzAndPatService;
  }): void {
    this.mfaPasskeyService = hooks.mfaPasskeyService;
    this.auditLogService = hooks.auditLogService;
    this.authzPatService = hooks.authzPatService;
  }

  constructor(deps: {
    db: DatabaseClient;
    logDb?: DatabaseClient;
    optionCenter: OptionCenter;
    authCache: AuthCacheManager;
    authSession: AuthSessionService;
    emailService: EmailService;
    passwordCrypto: PasswordTransportCrypto;
    passwordHashAlgorithm: PasswordHashAlgorithm;
    argon2Overrides?: Argon2Params;
    defaultLanguage?: string;
    nowSeconds?: () => number;
    onLogError?: (message: string) => void;
    onInvalidateUserTokens?: (userId: number) => Promise<void>;
  }) {
    this.db = deps.db;
    this.logDb = deps.logDb ?? deps.db;
    this.optionCenter = deps.optionCenter;
    this.authCache = deps.authCache;
    this.authSession = deps.authSession;
    this.emailService = deps.emailService;
    this.passwordCrypto = deps.passwordCrypto;
    this.passwordHashAlgorithm = deps.passwordHashAlgorithm;
    this.argon2Overrides = deps.argon2Overrides;
    this.defaultLanguage = deps.defaultLanguage ?? 'en';
    this.nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.onLogError = deps.onLogError;
    this.onInvalidateUserTokens = deps.onInvalidateUserTokens;
  }

  private hashPassword(plaintext: string): Promise<string> {
    return hashAccountPassword(
      plaintext,
      this.passwordHashAlgorithm,
      this.argon2Overrides,
    );
  }

  /** `GET /api/verification?email=` — validates policy, checks uniqueness, and sends a 6-char code. */
  async sendRegistrationVerificationCode(
    rawEmail: string,
    acceptLanguageHeader: string,
  ): Promise<void> {
    const normalizedEmail = validateAccountEmailPolicy(
      rawEmail,
      this.optionCenter,
    );
    const taken = await isEmailAlreadyTaken(this.db, normalizedEmail);
    if (taken) {
      throw new ResponseError({
        message: createMessage('Email address is already in use'),
      });
    }

    const code = await this.emailService.registerCode('v', normalizedEmail);
    const language = await resolveBackendLanguage({
      acceptLanguage: acceptLanguageHeader,
      defaultLanguage: this.defaultLanguage,
    });
    await this.emailService.sendRegistrationVerificationEmail(
      normalizedEmail,
      code,
      language,
    );
  }

  /** `GET /api/reset_password?email=` — anti-enumeration password reset link sender. */
  async sendPasswordResetLink(
    rawEmail: string,
    acceptLanguageHeader: string,
  ): Promise<void> {
    const normalizedEmail = normalizeEmail(rawEmail);
    if (
      !normalizedEmail ||
      normalizedEmail.length > 50 ||
      !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(normalizedEmail)
    ) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }

    const lookup = await findUniqueUserByEmail(this.db, normalizedEmail);
    if (lookup.kind !== 'found') {
      // Uniform 200 success to prevent email enumeration.
      return;
    }

    try {
      const token = await this.emailService.registerCode('r', normalizedEmail);
      const userLang = parseUserSetting(lookup.user.setting).language;
      const language = await resolveBackendLanguage({
        userSettingLoaded: Boolean(userLang),
        userSettingLanguage:
          typeof userLang === 'string' ? userLang : undefined,
        acceptLanguage: acceptLanguageHeader,
        defaultLanguage: this.defaultLanguage,
      });
      await this.emailService.sendPasswordResetEmail(
        normalizedEmail,
        token,
        language,
      );
    } catch (error) {
      this.onLogError?.(
        `[AUTH] failed to send password reset email: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** `POST /api/user/reset` — verifies reset token, sets a 12-char password, and revokes all sessions. */
  async resetPasswordWithToken(params: {
    email: string;
    token: string;
  }): Promise<string> {
    const normalizedEmail = normalizeEmail(params.email);
    const trimmedToken = params.token.trim();
    if (!normalizedEmail || !trimmedToken) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }

    const valid = await this.emailService.verifyCode(
      'r',
      normalizedEmail,
      trimmedToken,
    );
    if (!valid) {
      throw new ResponseError({
        message: createMessage('Password reset link is invalid or has expired'),
      });
    }

    const lookup = await findUniqueUserByEmail(this.db, normalizedEmail);
    if (lookup.kind !== 'found') {
      throw new ResponseError({
        message: createMessage('Password reset link is invalid or has expired'),
      });
    }

    const generatedPassword = generateVerificationHexCode(12);
    const passwordHash = await this.hashPassword(generatedPassword);

    await this.db.transaction(async (tx) => {
      await this.authCache.incrementUserAuthVersionWithFenceInTx(
        tx,
        lookup.user.id,
      );
      await tx
        .update(users)
        .set({password: passwordHash})
        .where(eq(users.id, lookup.user.id));
    });

    await this.authCache.publishUserAuthCache(lookup.user.id, false);
    await this.authSession.revokeAllSessions(lookup.user.id, 'password_reset');
    await this.emailService.deleteCode('r', normalizedEmail);

    return generatedPassword;
  }

  /** `POST /api/user/register` — registers a new common user account. */
  async registerUser(dto: RegisterUserRequestDto): Promise<void> {
    if (!this.optionCenter.getBool('RegisterEnabled')) {
      throw new ResponseError({
        message: createMessage(
          'New user registration has been disabled by administrator',
        ),
      });
    }
    if (!this.optionCenter.getBool('PasswordRegisterEnabled')) {
      throw new ResponseError({
        message: createMessage(
          'Password registration has been disabled by administrator, please use third-party account verification',
        ),
      });
    }

    const username = dto.username.trim();
    if (!username || Array.from(username).length > 20) {
      throw new ResponseError({
        message: createMessage('Username must be 1 to 20 characters'),
      });
    }

    // Never trim passwords!
    const passwordPolicyErr = validateNewAccountPassword(dto.password);
    if (passwordPolicyErr) {
      throw new ResponseError({
        message: createMessage(passwordPolicyErr),
        code: 'PASSWORD_POLICY_REJECTED',
      });
    }

    const emailVerificationEnabled = this.optionCenter.getBool(
      'EmailVerificationEnabled',
    );
    let verifiedEmail = '';

    if (emailVerificationEnabled) {
      const rawEmail = dto.email ?? '';
      const rawCode = dto.verification_code?.trim() ?? '';
      if (!rawEmail.trim() || !rawCode) {
        throw new ResponseError({
          message: createMessage(
            'Email verification is enabled, please enter email address and verification code',
          ),
        });
      }
      verifiedEmail = validateAccountEmailPolicy(rawEmail, this.optionCenter);
      const codeValid = await this.emailService.verifyCode(
        'v',
        verifiedEmail,
        rawCode,
      );
      if (!codeValid) {
        throw new ResponseError({
          message: createMessage(
            'Verification code is incorrect or has expired',
          ),
        });
      }
    }

    const existingUser = await checkUserExistsOrDeleted(
      this.db,
      username,
      verifiedEmail,
    );
    if (existingUser) {
      throw new ResponseError({
        message: createMessage('Username already exists or has been deleted'),
      });
    }

    const inviterId = dto.aff_code
      ? await findInviterIdByAffCode(this.db, dto.aff_code)
      : 0;
    const complianceConfirmed =
      this.optionCenter.isPaymentComplianceConfirmed();
    const quotaForNewUser = Math.max(
      0,
      this.optionCenter.getInt('QuotaForNewUser', 0),
    );
    const quotaForInvitee =
      inviterId > 0 && complianceConfirmed
        ? Math.max(0, this.optionCenter.getInt('QuotaForInvitee', 0))
        : 0;
    const quotaForInviter =
      inviterId > 0 && complianceConfirmed
        ? Math.max(0, this.optionCenter.getInt('QuotaForInviter', 0))
        : 0;
    const initialQuota = Math.min(
      MAX_WALLET_QUOTA,
      quotaForNewUser + quotaForInvitee,
    );
    const passwordHash = await this.hashPassword(dto.password);

    let createdNewUserId = 0;
    let inviterUsername = '';
    await this.db.transaction(async (tx) => {
      if (verifiedEmail) {
        const available = await ensureEmailAvailableInTx(tx, verifiedEmail);
        if (!available) {
          throw new ResponseError({
            message: createMessage('Email address is already in use'),
          });
        }
      }
      const duplicateCheck = await checkUserExistsOrDeleted(
        tx,
        username,
        verifiedEmail,
      );
      if (duplicateCheck) {
        throw new ResponseError({
          message: createMessage('Username already exists or has been deleted'),
        });
      }

      const createdUser = await insertUser(tx, {
        username,
        passwordHash,
        displayName: username,
        email: verifiedEmail,
        role: USER_ROLE.COMMON,
        status: USER_STATUS.ENABLED,
        quota: initialQuota,
        inviterId,
      });
      createdNewUserId = createdUser.id;

      if (inviterId > 0) {
        const updatedInviter = await tx
          .update(users)
          .set({
            affCount: sql`${users.affCount} + 1`,
            ...(quotaForInviter > 0
              ? {
                  affQuota: sql`${users.affQuota} + ${quotaForInviter}`,
                  affHistory: sql`${users.affHistory} + ${quotaForInviter}`,
                }
              : {}),
          })
          .where(
            and(
              eq(users.id, inviterId),
              isNull(users.deletedAt),
              ...(quotaForInviter > 0
                ? [
                    lte(users.affQuota, MAX_WALLET_QUOTA - quotaForInviter),
                    lte(users.affHistory, MAX_WALLET_QUOTA - quotaForInviter),
                  ]
                : []),
            ),
          )
          .returning({username: users.username});
        inviterUsername = updatedInviter[0]?.username ?? '';
      }
    });

    const nowSec = this.nowSeconds();
    if (createdNewUserId > 0 && quotaForInvitee > 0) {
      const other = new LogOther();
      const content = other.setContent([{key: 'Invitation signup reward'}]);
      await insertLogRow(this.logDb, {
        userId: createdNewUserId,
        createdAt: nowSec,
        type: LogType.Topup,
        content,
        username,
        quota: quotaForInvitee,
        other: other.jsonString(),
      });
    }
    if (inviterId > 0 && quotaForInviter > 0) {
      const other = new LogOther();
      const content = other.setContent([
        {
          key: 'Referral reward for inviting {{invitee}}',
          params: {invitee: username},
        },
      ]);
      await insertLogRow(this.logDb, {
        userId: inviterId,
        createdAt: nowSec,
        type: LogType.Topup,
        content,
        username: inviterUsername,
        quota: quotaForInviter,
        other: other.jsonString(),
      });
    }

    if (verifiedEmail) {
      await this.emailService.deleteCode('v', verifiedEmail);
    }
  }

  /** `POST /api/user/login` — authenticates password (plain or transport-encrypted) and issues session or MFA challenge. */
  async loginUser(params: {
    dto: LoginUserRequestDto;
    ip: string;
    userAgent: string;
  }): Promise<
    | IssuedAuthBundle
    | {
        mfa_required: true;
        flow_token: string;
        methods: Array<'totp' | 'backup_code' | 'passkey'>;
        expires_in: number;
      }
  > {
    if (!this.optionCenter.getBool('PasswordLoginEnabled')) {
      throw new ResponseError({
        message: createMessage(
          'Password login has been disabled by administrator',
        ),
      });
    }

    const identifier = params.dto.username.trim();
    if (!identifier) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }

    let plaintextPassword: string;
    if (this.passwordCrypto.isEnabled()) {
      const encrypted = params.dto.password_encrypted ?? '';
      const kid = params.dto.encryption_key_id?.trim() ?? '';
      if (!encrypted || !kid) {
        throw new ResponseError({message: createMessage('Invalid parameters')});
      }
      try {
        plaintextPassword = this.passwordCrypto.decryptPassword(encrypted, kid);
      } catch (error) {
        if (error instanceof PasswordEncryptionError) {
          throw new ResponseError({
            message: createMessage(
              'Username or password is incorrect, or user has been banned',
            ),
          });
        }
        throw error;
      }
    } else {
      plaintextPassword = params.dto.password ?? '';
      if (!plaintextPassword) {
        throw new ResponseError({message: createMessage('Invalid parameters')});
      }
    }

    const user = await findUserByLoginIdentifier(this.db, identifier);
    if (!user || user.password.trim() === '') {
      throw new ResponseError({
        message: createMessage(
          'Username or password is incorrect, or user has been banned',
        ),
      });
    }

    const passwordMatches = await verifyAccountPassword(
      plaintextPassword,
      user.password,
    );
    if (!passwordMatches || user.status !== USER_STATUS.ENABLED) {
      void this.auditLogService?.record({
        category: 'login',
        action: 'login.password_failed',
        actorUserId: user.id,
        actorUsername: user.username,
        actorRole: user.role,
        targetUserId: user.id,
        authMethod: 'password',
        status: 'failure',
        statusCode: 400,
        ip: params.ip,
        userAgent: params.userAgent,
      });
      throw new ResponseError({
        message: createMessage(
          'Username or password is incorrect, or user has been banned',
        ),
      });
    }

    if (this.mfaPasskeyService) {
      const secState = await this.mfaPasskeyService.getUserSecurityMethodsState(
        user.id,
      );
      if (secState.twoFaEnabled || secState.passkeyEnabled) {
        return this.mfaPasskeyService.issueSecondFactorLoginChallenge({
          user,
          loginMethod: 'password',
        });
      }
    }

    const nowSec = this.nowSeconds();
    await updateUserLastLoginAt(this.db, user.id, nowSec);
    const updatedUser = {...user, lastLoginAt: nowSec};

    const bundle = await this.authSession.createLoginSession({
      user: updatedUser,
      loginMethod: 'password',
      ip: params.ip,
      userAgent: params.userAgent,
    });

    void this.auditLogService?.record({
      category: 'login',
      action: 'login.password',
      actorUserId: user.id,
      actorUsername: user.username,
      actorRole: user.role,
      targetUserId: user.id,
      authMethod: 'password',
      sessionId: bundle.session.sid,
      status: 'success',
      statusCode: 200,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    return bundle;
  }

  /** `GET /api/user/self` — returns `SelfUserVo` for the authenticated actor. */
  async getSelf(userId: number): Promise<SelfUserVo> {
    const user = await findUserById(this.db, userId);
    if (!user) {
      throw new ResponseError({
        message: createMessage('User does not exist'),
        statusCode: 401,
        code: 'AUTH_SESSION_REVOKED',
      });
    }
    const affCode = await ensureUserAffCode(this.db, user);
    return buildSelfUserVo({...user, affCode});
  }

  /** `GET /api/user/aff` — returns the user's referral code, generating one if empty. */
  async getSelfAffCode(userId: number): Promise<string> {
    const user = await findUserById(this.db, userId);
    if (!user) {
      throw new ResponseError({message: createMessage('User does not exist')});
    }
    return ensureUserAffCode(this.db, user);
  }

  /**
   * `POST /api/user/self` — handles `sidebar_modules`, `language`, profile edits,
   * and browser-session password changes (rotating current session `sv + 1` and revoking others).
   */
  async updateSelf(params: {
    actor: AuthenticatedActor;
    dto: UpdateSelfRequestDto;
    rawBody: Record<string, unknown>;
    acceptLanguageHeader: string;
    securityProofHeader?: string;
  }): Promise<
    | {kind: 'setting_updated'}
    | {kind: 'profile_updated'}
    | {
        kind: 'password_changed';
        accessToken?: string;
        accessExpiresAt?: number;
        session?: LoginSessionView;
        notificationWarning: boolean;
      }
  > {
    const {actor, dto, rawBody} = params;
    const requestedPassword = dto.password ?? '';

    // Mode A: sidebar_modules update
    if (
      requestedPassword === '' &&
      Object.prototype.hasOwnProperty.call(rawBody, 'sidebar_modules')
    ) {
      const user = await findUserById(this.db, actor.userId);
      if (!user) {
        throw new ResponseError({
          message: createMessage('User does not exist'),
        });
      }
      const nextSetting: UserSettingJson = {
        ...parseUserSetting(user.setting),
        sidebar_modules:
          typeof dto.sidebar_modules === 'string'
            ? dto.sidebar_modules
            : JSON.stringify(dto.sidebar_modules ?? {}),
      };
      await this.db
        .update(users)
        .set({setting: nextSetting})
        .where(eq(users.id, actor.userId));
      await this.authCache.publishUserAuthCache(actor.userId, false);
      return {kind: 'setting_updated'};
    }

    // Mode B: language preference update
    if (
      requestedPassword === '' &&
      Object.prototype.hasOwnProperty.call(rawBody, 'language')
    ) {
      const user = await findUserById(this.db, actor.userId);
      if (!user) {
        throw new ResponseError({
          message: createMessage('User does not exist'),
        });
      }
      const nextSetting: UserSettingJson = {
        ...parseUserSetting(user.setting),
        language: String(dto.language ?? '').trim(),
      };
      await this.db
        .update(users)
        .set({setting: nextSetting})
        .where(eq(users.id, actor.userId));
      await this.authCache.publishUserAuthCache(actor.userId, false);
      return {kind: 'setting_updated'};
    }

    const nextUsername =
      dto.username !== undefined ? dto.username.trim() : undefined;
    const nextDisplayName =
      dto.display_name !== undefined ? dto.display_name.trim() : undefined;

    if (
      nextUsername !== undefined &&
      nextUsername !== '' &&
      Array.from(nextUsername).length > 20
    ) {
      throw new ResponseError({
        message: createMessage('Username must be 1 to 20 characters'),
      });
    }
    if (
      nextDisplayName !== undefined &&
      Array.from(nextDisplayName).length > 20
    ) {
      throw new ResponseError({
        message: createMessage('Display name must be 20 characters or fewer'),
      });
    }

    // Mode C1: Password change (supports browser session + PAT step-up `ROADMAP.md:341`).
    if (requestedPassword !== '') {
      if (!actor.sessionId) {
        throw new ResponseError({
          message: 'a dashboard login session is required',
          statusCode: 403,
          code: 'AUTH_SESSION_REQUIRED',
          includeMessageKey: false,
        });
      }

      if (actor.isPat && this.authzPatService) {
        const holdsSecurityWrite =
          await this.authzPatService.actorHasPermission(
            actor,
            'account_security',
            'write',
          );
        if (!holdsSecurityWrite) {
          throw new ResponseError({
            statusCode: 403,
            code: 'PAT_SCOPE_DENIED',
            message:
              "Personal access token requires 'account_security:write' to change password",
          });
        }
      }

      const preUser = await findUserById(this.db, actor.userId);
      if (!preUser) {
        throw new ResponseError({
          message: createMessage('User does not exist'),
        });
      }

      let verifiedViaStepUpProof = false;
      if (this.mfaPasskeyService) {
        const expectedScope =
          preUser.password.trim() === ''
            ? SECURITY_VERIFICATION_SCOPES.ACCOUNT_PASSWORD_SET
            : SECURITY_VERIFICATION_SCOPES.ACCOUNT_PASSWORD_CHANGE;
        const secState =
          await this.mfaPasskeyService.getUserSecurityMethodsState(
            actor.userId,
          );
        const mustUseProof =
          Boolean(params.securityProofHeader?.trim()) ||
          actor.isPat === true ||
          secState.twoFaEnabled ||
          secState.passkeyEnabled ||
          !secState.hasPassword;

        if (mustUseProof) {
          await this.mfaPasskeyService.consumeSecurityProof({
            rawProofHeader: params.securityProofHeader,
            actor,
            expectedScope,
          });
          verifiedViaStepUpProof = true;
        }
      }

      const policyError = validateNewAccountPassword(requestedPassword);
      if (policyError) {
        throw new ResponseError({
          message: createMessage(policyError),
          code: 'PASSWORD_POLICY_REJECTED',
        });
      }

      let userEmail = '';
      let userLang: string | undefined;
      let newAuthVersion = 1;

      const newPasswordHash = await this.hashPassword(requestedPassword);

      await this.db.transaction(async (tx) => {
        const current = await findUserByIdForUpdate(tx, actor.userId);
        if (!current) {
          throw new ResponseError({
            message: createMessage('User does not exist'),
          });
        }

        if (current.password.trim() !== '') {
          if (!verifiedViaStepUpProof) {
            const origPass = dto.original_password ?? '';
            const origMatches =
              origPass !== '' &&
              (await verifyAccountPassword(origPass, current.password));
            if (!origMatches) {
              throw new ResponseError({
                message: createMessage('Current password is incorrect.'),
                code: 'CURRENT_PASSWORD_INVALID',
              });
            }
          }

          const sameAsCurrent = await verifyAccountPassword(
            requestedPassword,
            current.password,
          );
          if (sameAsCurrent) {
            throw new ResponseError({
              message: createMessage(
                'New password must be different from current password',
              ),
              code: 'PASSWORD_POLICY_REJECTED',
            });
          }
        }

        if (nextUsername && nextUsername !== current.username) {
          const taken = await checkUserExistsOrDeleted(tx, nextUsername);
          if (taken) {
            throw new ResponseError({
              message: createMessage(
                'Username already exists or has been deleted',
              ),
            });
          }
        }

        newAuthVersion =
          await this.authCache.incrementUserAuthVersionWithFenceInTx(
            tx,
            actor.userId,
          );

        await tx
          .update(users)
          .set({
            password: newPasswordHash,
            ...(nextUsername ? {username: nextUsername} : {}),
            ...(nextDisplayName !== undefined
              ? {displayName: nextDisplayName}
              : {}),
          })
          .where(eq(users.id, actor.userId));

        userEmail = current.email;
        const parsedSetting = parseUserSetting(current.setting);
        userLang =
          typeof parsedSetting.language === 'string'
            ? parsedSetting.language
            : undefined;
      });

      await this.authCache.publishUserAuthCache(actor.userId, false);

      let rotated:
        | {
            accessToken: string;
            accessExpiresAt: number;
            session: LoginSessionView;
          }
        | undefined;

      if (actor.isPat) {
        // Security change via PAT revokes ALL browser sessions and keeps the current PAT (`ROADMAP.md:341`)!
        await this.authSession.revokeAllSessions(
          actor.userId,
          'password_changed',
        );
      } else {
        rotated = await this.authSession.advanceCurrentSessionToUserVersion({
          userId: actor.userId,
          sid: actor.sessionId,
          newUserAuthVersion: newAuthVersion,
          reason: 'password_changed',
        });
      }

      let notificationWarning = false;
      if (userEmail.trim() !== '') {
        try {
          const language = await resolveBackendLanguage({
            userSettingLoaded: Boolean(userLang),
            userSettingLanguage: userLang,
            acceptLanguage: params.acceptLanguageHeader,
            defaultLanguage: this.defaultLanguage,
          });
          await this.emailService.sendSecurityChangeNoticeEmail(
            userEmail,
            'email.security_event.password_updated',
            language,
          );
        } catch (error) {
          notificationWarning = true;
          this.onLogError?.(
            `[AUTH] failed to send password change security notice: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      return {
        kind: 'password_changed',
        ...(rotated
          ? {
              accessToken: rotated.accessToken,
              accessExpiresAt: rotated.accessExpiresAt,
              session: rotated.session,
            }
          : {}),
        notificationWarning,
      };
    }

    // Mode C2: Profile-only update (`username` / `display_name`).
    await this.db.transaction(async (tx) => {
      const current = await findUserByIdForUpdate(tx, actor.userId);
      if (!current) {
        throw new ResponseError({
          message: createMessage('User does not exist'),
        });
      }
      if (nextUsername && nextUsername !== current.username) {
        const taken = await checkUserExistsOrDeleted(tx, nextUsername);
        if (taken) {
          throw new ResponseError({
            message: createMessage(
              'Username already exists or has been deleted',
            ),
          });
        }
      }

      const patch: Partial<typeof users.$inferInsert> = {};
      if (nextUsername) {
        patch.username = nextUsername;
      }
      if (nextDisplayName !== undefined) {
        patch.displayName = nextDisplayName;
      }
      if (Object.keys(patch).length > 0) {
        await tx.update(users).set(patch).where(eq(users.id, actor.userId));
      }
    });

    await this.authCache.publishUserAuthCache(actor.userId, false);
    return {kind: 'profile_updated'};
  }

  /** `POST /api/user/setting` — validates and updates notification and privacy settings. */
  async updateUserSetting(
    actor: AuthenticatedActor,
    dto: UpdateUserSettingRequestDto,
  ): Promise<void> {
    const notifyType = dto.notify_type;
    if (
      notifyType !== 'email' &&
      notifyType !== 'webhook' &&
      notifyType !== 'bark' &&
      notifyType !== 'gotify'
    ) {
      throw new ResponseError({message: createMessage('Invalid warning type')});
    }
    if (dto.quota_warning_threshold < 0) {
      throw new ResponseError({
        message: createMessage('Reminder threshold cannot be negative'),
      });
    }

    if (notifyType === 'webhook') {
      const url = dto.webhook_url?.trim() ?? '';
      if (!url) {
        throw new ResponseError({
          message: createMessage('Webhook URL cannot be empty'),
        });
      }
      if (!validateHttpUrl(url, false)) {
        throw new ResponseError({
          message: createMessage('Invalid Webhook URL'),
        });
      }
    } else if (notifyType === 'email') {
      const notifEmail = dto.notification_email?.trim() ?? '';
      if (notifEmail !== '' && !notifEmail.includes('@')) {
        throw new ResponseError({
          message: createMessage('Invalid email address'),
        });
      }
    } else if (notifyType === 'bark') {
      const url = dto.bark_url?.trim() ?? '';
      if (!url) {
        throw new ResponseError({
          message: createMessage('Bark push URL cannot be empty'),
        });
      }
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        throw new ResponseError({
          message: createMessage('URL must start with http:// or https://'),
        });
      }
      if (!validateHttpUrl(url, true)) {
        throw new ResponseError({
          message: createMessage('Invalid Bark push URL'),
        });
      }
    } else if (notifyType === 'gotify') {
      const url = dto.gotify_url?.trim() ?? '';
      const token = dto.gotify_token?.trim() ?? '';
      if (!url) {
        throw new ResponseError({
          message: createMessage('Gotify server URL cannot be empty'),
        });
      }
      if (!token) {
        throw new ResponseError({
          message: createMessage('Gotify token cannot be empty'),
        });
      }
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        throw new ResponseError({
          message: createMessage('URL must start with http:// or https://'),
        });
      }
      if (!validateHttpUrl(url, true)) {
        throw new ResponseError({
          message: createMessage('Invalid Gotify server URL'),
        });
      }
    }

    const user = await findUserById(this.db, actor.userId);
    if (!user) {
      throw new ResponseError({message: createMessage('User does not exist')});
    }

    const prev = parseUserSetting(user.setting);
    let gotifyPriority = dto.gotify_priority ?? 5;
    if (gotifyPriority < 0 || gotifyPriority > 10) {
      gotifyPriority = 5;
    }

    const next: UserSettingJson = {
      ...prev,
      notify_type: notifyType,
      quota_warning_threshold: dto.quota_warning_threshold,
      accept_unset_model_ratio_model: Boolean(
        dto.accept_unset_model_ratio_model,
      ),
      record_ip_log: Boolean(dto.record_ip_log),
      notification_email:
        notifyType === 'email' ? (dto.notification_email?.trim() ?? '') : '',
      webhook_url:
        notifyType === 'webhook' ? (dto.webhook_url?.trim() ?? '') : '',
      webhook_secret:
        notifyType === 'webhook' ? (dto.webhook_secret ?? '') : '',
      bark_url: notifyType === 'bark' ? (dto.bark_url?.trim() ?? '') : '',
      gotify_url: notifyType === 'gotify' ? (dto.gotify_url?.trim() ?? '') : '',
      gotify_token:
        notifyType === 'gotify' ? (dto.gotify_token?.trim() ?? '') : '',
      gotify_priority: notifyType === 'gotify' ? gotifyPriority : 5,
    };

    if (dto.quota_warning_enabled !== undefined) {
      next.quota_warning_enabled = dto.quota_warning_enabled;
    }
    if (actor.role >= USER_ROLE.ADMIN) {
      if (dto.upstream_model_update_notify_enabled !== undefined) {
        next.upstream_model_update_notify_enabled =
          dto.upstream_model_update_notify_enabled;
      }
      if (dto.channel_notify_enabled !== undefined) {
        next.channel_notify_enabled = dto.channel_notify_enabled;
      }
    }

    await this.db
      .update(users)
      .set({setting: next})
      .where(eq(users.id, actor.userId));
    await this.authCache.publishUserAuthCache(actor.userId, false);
  }

  /** `DELETE /api/user/self` — soft-deletes caller (refusing root) and revokes all sessions. */
  async deleteSelf(actor: AuthenticatedActor): Promise<void> {
    if (!actor.sessionId) {
      throw new ResponseError({
        message: 'a dashboard login session is required',
        statusCode: 403,
        code: 'AUTH_SESSION_REQUIRED',
        includeMessageKey: false,
      });
    }

    let nextAuthVersion = 1;
    await this.db.transaction(async (tx) => {
      const current = await findUserByIdForUpdate(tx, actor.userId);
      if (!current) {
        throw new ResponseError({
          message: createMessage('User does not exist'),
        });
      }
      if (current.role === USER_ROLE.ROOT) {
        throw new ResponseError({
          message: createMessage('Cannot delete super administrator account'),
        });
      }
      nextAuthVersion =
        await this.authCache.incrementUserAuthVersionWithFenceInTx(
          tx,
          actor.userId,
        );
      await softDeleteUserInTx(tx, actor.userId);
    });

    await this.authCache.publishCommittedUserAuthVersion(
      actor.userId,
      nextAuthVersion,
    );
    await this.authSession.revokeAllSessions(actor.userId, 'user_deleted');
    await this.authCache.invalidateUserCache(actor.userId);
    await this.onInvalidateUserTokens?.(actor.userId);
  }

  /** `GET /api/user/` — paginated unscoped admin list. */
  async adminListUsers(params: {
    page: number;
    pageSize: number;
    sortBy?: string;
    sortOrder?: string;
  }): Promise<{
    page: number;
    page_size: number;
    total: number;
    items: AdminUserVo[];
  }> {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(100, Math.max(1, params.pageSize));
    const {items, total} = await listUsersPage(this.db, {
      page,
      pageSize,
      sortBy: params.sortBy,
      sortOrder: params.sortOrder,
    });
    return {
      page,
      page_size: pageSize,
      total,
      items: items.map(buildAdminUserVo),
    };
  }

  /** `GET /api/user/search` — paginated filtered admin search. */
  async adminSearchUsers(params: {
    keyword?: string;
    group?: string;
    role?: number;
    status?: number;
    page: number;
    pageSize: number;
    sortBy?: string;
    sortOrder?: string;
  }): Promise<{
    page: number;
    page_size: number;
    total: number;
    items: AdminUserVo[];
  }> {
    const page = Math.max(1, params.page);
    const pageSize = Math.min(100, Math.max(1, params.pageSize));
    const {items, total} = await searchUsersPage(this.db, {
      ...params,
      page,
      pageSize,
    });
    return {
      page,
      page_size: pageSize,
      total,
      items: items.map(buildAdminUserVo),
    };
  }

  /** `GET /api/user/:id` — reads single user subject to `myRole === ROOT || myRole > targetRole`. */
  async adminGetUser(myRole: number, targetId: number): Promise<AdminUserVo> {
    const target = await findUserById(this.db, targetId);
    if (!target) {
      throw new ResponseError({message: createMessage('User does not exist')});
    }
    if (!canManageTargetRole(myRole, target.role)) {
      throw new ResponseError({
        message: createMessage(
          'No permission to access users of same or higher level',
        ),
      });
    }
    return buildAdminUserVo(target);
  }

  /** `POST /api/user/` — creates a user enforcing strict `newRole < myRole` dominance. */
  async adminCreateUser(
    myRole: number,
    dto: AdminCreateUserRequestDto,
  ): Promise<void> {
    const username = dto.username.trim();
    if (!username || Array.from(username).length > 20) {
      throw new ResponseError({
        message: createMessage('Username must be 1 to 20 characters'),
      });
    }
    const displayName = dto.display_name?.trim() || username;
    if (Array.from(displayName).length > 20) {
      throw new ResponseError({
        message: createMessage('Display name must be 20 characters or fewer'),
      });
    }

    const newRole = dto.role ?? USER_ROLE.COMMON;
    if (!isValidRole(newRole) || newRole === USER_ROLE.GUEST) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }
    if (newRole >= myRole) {
      throw new ResponseError({
        message: createMessage(
          'Cannot create users with permission level equal to or higher than yourself',
        ),
      });
    }

    const passwordErr = validateNewAccountPassword(dto.password);
    if (passwordErr) {
      throw new ResponseError({
        message: createMessage(passwordErr),
        code: 'PASSWORD_POLICY_REJECTED',
      });
    }

    const exists = await checkUserExistsOrDeleted(this.db, username);
    if (exists) {
      throw new ResponseError({
        message: createMessage('Username already exists or has been deleted'),
      });
    }

    const passwordHash = await this.hashPassword(dto.password);
    await insertUser(this.db, {
      username,
      passwordHash,
      displayName,
      role: newRole,
      group: dto.group?.trim() || 'default',
      remark: dto.remark?.trim() ?? '',
    });
  }

  /**
   * `POST /api/user/:id` — updates user fields (`myRole === ROOT || myRole > targetRole`);
   * increments `auth_version` and revokes sessions when `password` or `group` changes.
   */
  async adminUpdateUser(
    myRole: number,
    targetId: number,
    dto: AdminUpdateUserRequestDto,
  ): Promise<void> {
    if (dto.id !== undefined && dto.id !== targetId) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }

    const username = dto.username.trim();
    if (!username || Array.from(username).length > 20) {
      throw new ResponseError({
        message: createMessage('Username must be 1 to 20 characters'),
      });
    }
    const displayName = dto.display_name?.trim() ?? '';
    if (Array.from(displayName).length > 20) {
      throw new ResponseError({
        message: createMessage('Display name must be 20 characters or fewer'),
      });
    }
    const remark = dto.remark ?? '';
    if (Array.from(remark).length > 255) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }

    const requestedPassword = dto.password ?? '';
    let newPasswordHash: string | undefined;
    if (requestedPassword !== '') {
      const passwordErr = validateNewAccountPassword(requestedPassword);
      if (passwordErr) {
        throw new ResponseError({
          message: createMessage(passwordErr),
          code: 'PASSWORD_POLICY_REJECTED',
        });
      }
      newPasswordHash = await this.hashPassword(requestedPassword);
    }

    let securityChanged = false;

    await this.db.transaction(async (tx) => {
      const origin = await findUserByIdForUpdate(tx, targetId);
      if (!origin) {
        throw new ResponseError({
          message: createMessage('User does not exist'),
        });
      }
      if (!canManageTargetRole(myRole, origin.role)) {
        throw new ResponseError({
          message: createMessage(
            'No permission to update users of same or higher permission level',
          ),
        });
      }
      if (
        dto.role !== undefined &&
        dto.role !== 0 &&
        dto.role !== origin.role
      ) {
        throw new ResponseError({message: createMessage('Invalid parameters')});
      }
      if (username !== origin.username) {
        const taken = await checkUserExistsOrDeleted(tx, username);
        if (taken) {
          throw new ResponseError({
            message: createMessage(
              'Username already exists or has been deleted',
            ),
          });
        }
      }

      const nextGroup =
        dto.group !== undefined && dto.group.trim() !== ''
          ? dto.group.trim()
          : origin.group;
      securityChanged =
        newPasswordHash !== undefined || nextGroup !== origin.group;

      if (securityChanged) {
        await this.authCache.incrementUserAuthVersionWithFenceInTx(
          tx,
          targetId,
        );
      }

      await tx
        .update(users)
        .set({
          username,
          displayName:
            dto.display_name !== undefined ? displayName : origin.displayName,
          group: nextGroup,
          remark: dto.remark !== undefined ? remark : origin.remark,
          ...(newPasswordHash ? {password: newPasswordHash} : {}),
        })
        .where(eq(users.id, targetId));
    });

    await this.authCache.publishUserAuthCache(targetId, false);
    if (securityChanged) {
      await this.authSession.revokeAllSessions(targetId, 'admin_user_update');
    }
  }

  /** `POST /api/user/manage` — enable, disable, promote, demote, soft-delete, or adjust quota. */
  async adminManageUser(
    myRole: number,
    dto: AdminManageUserRequestDto,
    operator?: {userId: number; username: string; ip?: string},
  ): Promise<{role: number; status: number} | null> {
    if (dto.action === 'add_quota') {
      await this.adminAdjustUserQuota({
        myRole,
        targetId: dto.id,
        modeRaw: dto.mode,
        valueRaw: dto.value,
        operator,
      });
      return null;
    }

    const target = await findUserByIdUnscoped(this.db, dto.id);
    if (!target) {
      throw new ResponseError({message: createMessage('User does not exist')});
    }
    if (!canManageTargetRole(myRole, target.role)) {
      throw new ResponseError({
        message: createMessage(
          'No permission to update users of same or higher permission level',
        ),
      });
    }

    if (dto.action === 'delete') {
      if (target.role === USER_ROLE.ROOT) {
        throw new ResponseError({
          message: createMessage('Cannot delete super administrator account'),
        });
      }
      let nextVersion = target.authVersion + 1;
      await this.db.transaction(async (tx) => {
        nextVersion =
          await this.authCache.incrementUserAuthVersionWithFenceInTx(
            tx,
            target.id,
          );
        await softDeleteUserInTx(tx, target.id);
      });
      await this.authCache.publishCommittedUserAuthVersion(
        target.id,
        nextVersion,
      );
      await this.authSession.revokeAllSessions(target.id, 'user_deleted');
      await this.authCache.invalidateUserCache(target.id);
      await this.onInvalidateUserTokens?.(target.id);
      return null;
    }

    let nextRole = target.role;
    let nextStatus = target.status;
    let revokeReason: string | undefined;

    if (dto.action === 'disable') {
      if (target.role === USER_ROLE.ROOT) {
        throw new ResponseError({
          message: createMessage('Cannot disable super administrator user'),
        });
      }
      nextStatus = USER_STATUS.DISABLED;
      revokeReason = 'user_security_changed';
    } else if (dto.action === 'enable') {
      nextStatus = USER_STATUS.ENABLED;
    } else if (dto.action === 'promote') {
      if (myRole !== USER_ROLE.ROOT) {
        throw new ResponseError({
          message: createMessage(
            'Regular administrators cannot promote other users to administrator',
          ),
        });
      }
      if (target.role >= USER_ROLE.ADMIN) {
        throw new ResponseError({
          message: createMessage('This user is already an administrator'),
        });
      }
      nextRole = USER_ROLE.ADMIN;
      revokeReason = 'user_security_changed';
    } else if (dto.action === 'demote') {
      if (target.role === USER_ROLE.ROOT) {
        throw new ResponseError({
          message: createMessage('Cannot demote super administrator user'),
        });
      }
      if (target.role === USER_ROLE.COMMON) {
        throw new ResponseError({
          message: createMessage('This user is already a common user'),
        });
      }
      nextRole = USER_ROLE.COMMON;
      revokeReason = 'admin_demote';
    }

    await this.db.transaction(async (tx) => {
      await this.authCache.incrementUserAuthVersionWithFenceInTx(tx, target.id);
      await tx
        .update(users)
        .set({role: nextRole, status: nextStatus})
        .where(eq(users.id, target.id));
    });

    await this.authCache.publishUserAuthCache(target.id, false);
    if (revokeReason) {
      await this.authSession.revokeAllSessions(target.id, revokeReason);
      await this.onInvalidateUserTokens?.(target.id);
    }

    return {role: nextRole, status: nextStatus};
  }

  /**
   * Manual admin quota adjustment (`add` / `subtract` / `override`, `ROADMAP.md:321`):
   * - `override` is bounded to `[-MAX_WALLET_QUOTA, +MAX_WALLET_QUOTA]`.
   * - Root may adjust peers and itself (`canManageTargetRole`).
   * - Syncs ONLY the committed delta to `authCache`.
   * - Writes BOTH a top-up log entry (`LogType.Topup`) and an audit/manage log entry (`LogType.Manage`).
   */
  async adminAdjustUserQuota(params: {
    myRole: number;
    targetId: number;
    modeRaw: 'add' | 'subtract' | 'override' | undefined;
    valueRaw: number | undefined;
    remark?: string;
    operator?: {userId: number; username: string; ip?: string};
  }): Promise<{
    previous_quota: number;
    quota: number;
    delta: number;
  }> {
    const mode = params.modeRaw ?? 'add';
    if (params.valueRaw === undefined || !Number.isFinite(params.valueRaw)) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }
    const amount = Math.trunc(params.valueRaw);
    if ((mode === 'add' || mode === 'subtract') && amount <= 0) {
      throw new ResponseError({
        message: createMessage('Quota change amount cannot be zero'),
      });
    }
    if (Math.abs(amount) > MAX_WALLET_QUOTA) {
      throw new ResponseError({message: createMessage('Invalid parameters')});
    }

    let previousQuota = 0;
    let finalQuota = 0;
    let delta = 0;
    let targetUsername = '';

    await this.db.transaction(async (tx) => {
      const target = await findUserByIdForUpdate(tx, params.targetId);
      if (!target) {
        throw new ResponseError({
          message: createMessage('User does not exist'),
        });
      }
      if (!canManageTargetRole(params.myRole, target.role)) {
        throw new ResponseError({
          message: createMessage(
            'No permission to update users of same or higher permission level',
          ),
        });
      }

      let nextQuota: number;
      if (mode === 'add') {
        nextQuota = target.quota + amount;
      } else if (mode === 'subtract') {
        nextQuota = target.quota - amount;
      } else {
        nextQuota = amount;
      }

      if (
        !Number.isSafeInteger(nextQuota) ||
        nextQuota < -MAX_WALLET_QUOTA ||
        nextQuota > MAX_WALLET_QUOTA
      ) {
        throw new ResponseError({message: createMessage('Invalid parameters')});
      }

      previousQuota = target.quota;
      finalQuota = nextQuota;
      delta = nextQuota - target.quota;
      targetUsername = target.username;

      await tx
        .update(users)
        .set({quota: nextQuota})
        .where(eq(users.id, params.targetId));
    });

    await this.authCache.applyUserQuotaDelta(params.targetId, delta);

    const nowSec = this.nowSeconds();
    const operatorName = params.operator?.username || 'admin';
    const operatorId = params.operator?.userId ?? 0;
    const remark = (params.remark ?? '').trim();

    // 1. Top-up log entry (`LogType.Topup`)
    const topupOther = new LogOther();
    topupOther.setPublic('adjustment_mode', mode);
    topupOther.setPublic('previous_quota', previousQuota);
    topupOther.setPublic('new_quota', finalQuota);
    if (remark) {
      topupOther.setPublic('remark', remark);
    }
    topupOther.setAudit('operator_id', operatorId);
    topupOther.setAudit('operator_username', operatorName);
    const topupContent = topupOther.setContent([
      {
        key: 'Administrator {{operator}} adjusted wallet quota ({{mode}})',
        params: {operator: operatorName, mode},
      },
    ]);
    await insertLogRow(this.logDb, {
      userId: params.targetId,
      createdAt: nowSec,
      type: LogType.Topup,
      content: topupContent,
      username: targetUsername,
      quota: delta,
      ip: params.operator?.ip ?? '',
      other: topupOther.jsonString(),
    });

    // 2. Audit/manage log entry (`LogType.Manage`)
    const auditOther = new LogOther();
    auditOther.setAudit('event', 'manual_quota_adjustment');
    auditOther.setAudit('operator_id', operatorId);
    auditOther.setAudit('operator_username', operatorName);
    auditOther.setAudit('target_user_id', params.targetId);
    auditOther.setAudit('target_username', targetUsername);
    auditOther.setAudit('mode', mode);
    auditOther.setAudit('previous_quota', previousQuota);
    auditOther.setAudit('new_quota', finalQuota);
    auditOther.setAudit('delta', delta);
    if (remark) {
      auditOther.setAudit('remark', remark);
    }
    const auditContent = auditOther.setContent([
      {
        key: 'Audit: {{operator}} adjusted quota of {{target}} from {{before}} to {{after}}',
        params: {
          operator: operatorName,
          target: targetUsername,
          before: previousQuota,
          after: finalQuota,
        },
      },
    ]);
    await insertLogRow(this.logDb, {
      userId: params.targetId,
      createdAt: nowSec,
      type: LogType.Manage,
      content: auditContent,
      username: targetUsername,
      quota: delta,
      ip: params.operator?.ip ?? '',
      other: auditOther.jsonString(),
    });

    return {
      previous_quota: previousQuota,
      quota: finalQuota,
      delta,
    };
  }

  /**
   * `DELETE /api/user/:id` — permanently deletes the user row and all auth artifacts
   * (`myRole > targetRole` strictly!), preserving usage and billing history.
   */
  async adminHardDeleteUser(myRole: number, targetId: number): Promise<void> {
    const existing = await findUserByIdUnscoped(this.db, targetId);
    if (!existing) {
      throw new ResponseError({message: createMessage('User does not exist')});
    }
    if (myRole <= existing.role) {
      throw new ResponseError({
        message: createMessage(
          'No permission to update users of same or higher permission level',
        ),
      });
    }

    // Revoke active sessions and token cache entries in Valkey BEFORE deleting DB rows so cached credentials fail closed immediately.
    await this.authSession.revokeAllSessions(targetId, 'user_deleted');
    await this.onInvalidateUserTokens?.(targetId);

    let deletedAuthVersion = existing.authVersion + 1;
    await this.db.transaction(async (tx) => {
      deletedAuthVersion =
        await this.authCache.incrementUserAuthVersionWithFenceInTx(
          tx,
          targetId,
        );
      await hardDeleteUserAndAuthArtifactsInTx(tx, targetId);
    });

    await this.authCache.publishCommittedUserAuthVersion(
      targetId,
      deletedAuthVersion,
    );
    await this.authCache.invalidateUserCache(targetId);
  }

  /** Resolves configured user groups (`GroupRatio` + `UserUsableGroups`) for `/api/user/groups` and `/api/group/`. */
  resolveConfiguredGroups(): Record<string, {ratio: number; desc: string}> {
    const groupRatiosRaw = this.optionCenter.get('GroupRatio');
    const usableGroupsRaw = this.optionCenter.get('UserUsableGroups');

    let ratios: Record<string, number> = {default: 1, vip: 1, svip: 1};
    try {
      const parsed = JSON.parse(groupRatiosRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        ratios = parsed as Record<string, number>;
      }
    } catch {
      // Keep defaults on malformed JSON.
    }

    let descriptions: Record<string, string> = {
      default: 'Default group',
      vip: 'VIP group',
      svip: 'SVIP group',
    };
    if (usableGroupsRaw.trim() !== '') {
      try {
        const parsed = JSON.parse(usableGroupsRaw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          descriptions = parsed as Record<string, string>;
        }
      } catch {
        // Keep defaults on malformed JSON.
      }
    }

    const result: Record<string, {ratio: number; desc: string}> = {};
    const names = new Set([
      ...Object.keys(ratios),
      ...Object.keys(descriptions),
    ]);
    names.add('default');
    for (const name of names) {
      const ratioVal = Number(ratios[name]);
      result[name] = {
        ratio: Number.isFinite(ratioVal) ? ratioVal : 1,
        desc: descriptions[name] ?? name,
      };
    }
    return result;
  }

  /** Resolves groups usable by `actor` (`GET /api/user/self/groups`), including `"auto"` when configured. */
  async resolveUserSelfGroups(
    userId: number,
  ): Promise<Record<string, {ratio: number | 'auto'; desc: string}>> {
    const allConfigured = this.resolveConfiguredGroups();
    const userRow = await findUserById(this.db, userId);
    const userGroup = userRow?.group || 'default';

    let autoGroups: string[] = ['default'];
    try {
      const parsed = JSON.parse(this.optionCenter.get('AutoGroups')) as unknown;
      if (Array.isArray(parsed)) {
        autoGroups = parsed.filter(
          (g): g is string => typeof g === 'string' && g.trim() !== '',
        );
      }
    } catch {
      // Keep default
    }

    const out: Record<string, {ratio: number | 'auto'; desc: string}> = {};
    for (const [name, info] of Object.entries(allConfigured)) {
      out[name] = info;
    }
    if (!Object.prototype.hasOwnProperty.call(out, userGroup)) {
      out[userGroup] = {ratio: 1, desc: userGroup};
    }
    if (autoGroups.length > 0) {
      out.auto = {
        ratio: 'auto',
        desc: 'Automatic cascading group fallback',
      };
    }
    return out;
  }
}
