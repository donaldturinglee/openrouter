import {DeleteRegular, EditRegular} from '@gamecrafters/base-ui-icons';
import {Badge, Button, Checkbox, IconButton} from '@gamecrafters/base-ui/react';
import {useId} from 'react';

import {ModelIcon, ModelLink} from '@/features/pricing/Directory';
import {useTranslation} from '@/stores/locale';
import {formatNumber} from '@/utilities/format';

import {ModelPricing} from './ModelPricing';
import type {ModelMetadataItem} from './ModelsPage';

function renderSquareStateBadge(
  state: ModelMetadataItem['square_state'],
  t: (k: string) => string,
) {
  switch (state) {
    case 'visible':
      return (
        <Badge variant="success" size="small">
          {t('Visible')}
        </Badge>
      );
    case 'partial':
      return (
        <Badge variant="attention" size="small">
          {t('Partial')}
        </Badge>
      );
    case 'hidden':
      return (
        <Badge variant="danger" size="small">
          {t('Hidden')}
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" size="small">
          {t('Unavailable')}
        </Badge>
      );
  }
}

function renderNameRuleLabel(rule: number, t: (k: string) => string): string {
  switch (rule) {
    case 1:
      return t('Prefix match');
    case 2:
      return t('Contains text');
    case 3:
      return t('Suffix match');
    default:
      return t('Exact match');
  }
}

interface ModelCardProps {
  model: ModelMetadataItem;
  vendor: string;
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}

export function ModelCard({
  model,
  vendor,
  selected,
  onSelect,
  onEdit,
  onDelete,
}: ModelCardProps) {
  const {t, language} = useTranslation();
  const titleId = useId();
  const name = model.model_name;
  const tags = model.tags
    ?.split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);

  return (
    <article
      className="model-card"
      aria-labelledby={titleId}
      data-selected={selected}
    >
      <div className="model-info">
        <div className="model-header">
          <ModelIcon author={vendor || name} />
          <h2
            id={titleId}
            className="text-base leading-snug font-semibold [overflow-wrap:anywhere]"
          >
            {model.name_rule === 0 && model.square_state === 'visible' ? (
              <ModelLink id={name}>
                <span className="underline decoration-line-strong underline-offset-4 hover:text-accent">
                  {name}
                </span>
              </ModelLink>
            ) : (
              name
            )}
          </h2>
          <div className="model-meta flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
            {vendor && (
              <span title={t('Vendor')} className="[overflow-wrap:anywhere]">
                {vendor}
              </span>
            )}
            <span
              title={t('Matching Rule')}
              className={vendor ? 'model-meta-item' : ''}
            >
              {renderNameRuleLabel(model.name_rule, t)}
            </span>
            <span className="model-meta-item">
              {model.configured_channel_count === 1
                ? t('1 channel')
                : t('{{count}} channels', {
                    count: formatNumber(
                      model.configured_channel_count,
                      language,
                    ),
                  })}
            </span>
            {renderSquareStateBadge(model.square_state, t)}
            {!model.has_metadata && (
              <Badge variant="attention" size="small">
                {t('Unconfigured')}
              </Badge>
            )}
          </div>
          <div className="model-actions flex items-center gap-1">
            {model.has_metadata ? (
              <IconButton
                type="button"
                variant="invisible"
                icon={EditRegular}
                title={t('Edit')}
                aria-label={t('Edit')}
                onClick={onEdit}
              />
            ) : (
              <Button type="button" size="small" onClick={onEdit}>
                {t('Configure model')}
              </Button>
            )}
            {model.id > 0 && (
              <>
                <IconButton
                  type="button"
                  variant="danger"
                  icon={DeleteRegular}
                  title={t('Delete')}
                  aria-label={t('Delete')}
                  onClick={onDelete}
                />
                <label className="ml-1 flex h-7 cursor-pointer items-center border-l border-line pl-3">
                  <Checkbox
                    aria-label={`${t('Select card')} ${name}`}
                    checked={selected}
                    onChange={(e) => onSelect(e.target.checked)}
                  />
                </label>
              </>
            )}
          </div>
        </div>
        {model.description && (
          <p
            className="m-0 line-clamp-2 text-[13px] leading-5 [overflow-wrap:anywhere] text-ink-muted"
            title={model.description}
          >
            {model.description}
          </p>
        )}
        {tags?.length > 0 && (
          <div
            className="model-tags flex flex-wrap gap-1.5"
            aria-label={t('Tags')}
          >
            {tags.map((tag) => (
              <Badge variant="outline" size="small" key={tag}>
                {tag}
              </Badge>
            ))}
          </div>
        )}
      </div>
      <div className="model-pricing">
        <ModelPricing pricing={model.token_pricing} />
      </div>
    </article>
  );
}
