import {
  Badge,
  Card,
  Checkbox,
  Heading,
  NativeSelect,
  Text,
} from '@gamecrafters/base-ui/react';

import {useTranslation} from '@/stores/locale';

export interface PatCatalogGroupDto {
  group: 'self' | 'admin' | 'system';
  resources: Array<{
    resource: string;
    label: string;
    source: 'static' | 'authz';
    actions: string[];
  }>;
}

export interface AuthzCatalogResourceDto {
  resource: string;
  label: string;
  actions: Array<{
    action: string;
    scope: string;
    default_admin_granted: boolean;
    root_only: boolean;
  }>;
}

export interface RbacOverrideItem {
  resource: string;
  action: string;
  effect: 'allow' | 'deny';
}

export type PermissionMatrixProps =
  | {
      mode: 'pat';
      groups: readonly PatCatalogGroupDto[];
      selectedScopes: readonly string[];
      onChangeScopes: (next: string[]) => void;
      disabled?: boolean;
    }
  | {
      mode: 'rbac';
      catalog: readonly AuthzCatalogResourceDto[];
      overrides: readonly RbacOverrideItem[];
      onChangeOverrides: (next: RbacOverrideItem[]) => void;
      disabled?: boolean;
    };

/**
 * Shared fine-grained `PermissionMatrix` (`ROADMAP.md:362-363`):
 * - `mode="pat"`: checkbox matrix over the 15 static + dynamic `authz.Catalog()` resources for `nap_` PATs.
 * - `mode="rbac"`: tri-state (`inherit` / `allow` / `deny`, where `deny` wins) Casbin RBAC editor for `/users`.
 */
export function PermissionMatrix(props: PermissionMatrixProps) {
  const {t} = useTranslation();

  if (props.mode === 'pat') {
    const selectedSet = new Set(props.selectedScopes);
    const toggleScope = (scope: string, checked: boolean) => {
      const next = new Set(selectedSet);
      if (checked) {
        next.add(scope);
      } else {
        next.delete(scope);
      }
      props.onChangeScopes(Array.from(next));
    };

    const groupTitle: Record<'self' | 'admin' | 'system', string> = {
      self: t('Self-Service Scopes'),
      admin: t('Admin Operations & RBAC Scopes'),
      system: t('System Administration Scopes'),
    };

    return (
      <div className="space-y-4" data-testid="permission-matrix-pat">
        {props.groups.map((grp) => (
          <Card key={grp.group} padding="normal">
            <div className="mb-3 flex items-center justify-between">
              <Heading as="h3" size="small">
                {groupTitle[grp.group]}
              </Heading>
              <Badge variant="outline" size="small">
                {grp.group.toUpperCase()}
              </Badge>
            </div>
            <div className="space-y-2.5">
              {grp.resources.map((res) => (
                <div
                  key={res.resource}
                  className="flex flex-col gap-2 rounded-md border border-line p-2.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div>
                    <Text size="small" weight="semibold" className="block">
                      {res.label}
                    </Text>
                    <Text size="small" className="text-ink-muted">
                      <code>{res.resource}</code>
                    </Text>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    {res.actions.map((act) => {
                      const scope = `${res.resource}:${act}`;
                      return (
                        <label
                          key={scope}
                          className="flex cursor-pointer items-center gap-1.5 text-xs"
                        >
                          <Checkbox
                            checked={selectedSet.has(scope)}
                            disabled={props.disabled}
                            aria-label={scope}
                            onChange={(e) =>
                              toggleScope(scope, e.target.checked)
                            }
                          />
                          <span>{act}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        ))}
      </div>
    );
  }

  // `mode === 'rbac'`
  const overrideMap = new Map<string, 'allow' | 'deny'>();
  for (const ov of props.overrides) {
    overrideMap.set(`${ov.resource}:${ov.action}`, ov.effect);
  }

  const updateRbacEffect = (
    resource: string,
    action: string,
    value: 'inherit' | 'allow' | 'deny',
  ) => {
    const filtered = props.overrides.filter(
      (item) => !(item.resource === resource && item.action === action),
    );
    if (value === 'allow' || value === 'deny') {
      filtered.push({resource, action, effect: value});
    }
    props.onChangeOverrides(filtered);
  };

  return (
    <div className="space-y-3" data-testid="permission-matrix-rbac">
      {props.catalog.map((res) => (
        <Card key={res.resource} padding="normal">
          <Heading as="h3" size="small" className="mb-2">
            {res.label} (<code>{res.resource}</code>)
          </Heading>
          <div className="space-y-2">
            {res.actions.map((act) => {
              const current = overrideMap.get(act.scope) ?? 'inherit';
              return (
                <div
                  key={act.scope}
                  className="flex flex-col gap-2 rounded border border-line p-2 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex items-center gap-2">
                    <code className="text-xs font-medium">{act.scope}</code>
                    <Badge
                      variant={
                        act.default_admin_granted ? 'primary' : 'outline'
                      }
                      size="small"
                    >
                      {act.default_admin_granted
                        ? t('Baseline Granted')
                        : t('Baseline Denied')}
                    </Badge>
                  </div>
                  <div className="w-44">
                    <NativeSelect
                      aria-label={`rbac-${act.scope}`}
                      value={current}
                      disabled={props.disabled}
                      onChange={(e) =>
                        updateRbacEffect(
                          res.resource,
                          act.action,
                          e.target.value as 'inherit' | 'allow' | 'deny',
                        )
                      }
                    >
                      <option value="inherit">{t('Inherit Baseline')}</option>
                      <option value="allow">{t('Explicit Allow')}</option>
                      <option value="deny">{t('Explicit Deny (Wins)')}</option>
                    </NativeSelect>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      ))}
    </div>
  );
}
