import {
  autoUpdate,
  flip,
  offset,
  size,
  useFloating,
} from '@floating-ui/react-dom';
import {TagInput, useTagInput} from '@gamecrafters/base-ui/react';
import {
  AddRegular,
  ChevronDownRegular,
  ChevronUpRegular,
} from '@gamecrafters/base-ui-icons';
import {useEffect, useMemo, useState, type KeyboardEvent} from 'react';
import useSWR from 'swr';

import {useTranslation} from '@/stores/locale';
import type {ApiEnvelope} from '@/utilities/error';
import {api} from '@/utilities/http';

const modelSeparator = /[,，\t\r\n]+/;

function modelNames(text: string) {
  const names = text.split(modelSeparator).map((name) => name.trim());
  return [...new Set(names.filter(Boolean))];
}

function useChannelModels(channelType: number) {
  return useSWR(
    ['/api/channel/models', channelType],
    async ([url, type]) => {
      const {data} = await api.get<ApiEnvelope<{id: string}[]>>(url, {
        params: {type},
        skipErrorHandler: true,
      });
      if (!data.success || !Array.isArray(data.data)) return [];
      return data.data.map((item) => item.id);
    },
    {shouldRetryOnError: false},
  );
}

export function ChannelModelTags({
  channelType,
  value,
  onChange,
}: {
  channelType: number;
  value: string;
  onChange: (models: string) => void;
}) {
  const {t} = useTranslation();
  const models = useMemo(() => modelNames(value), [value]);
  const {data: catalog, isLoading} = useChannelModels(channelType);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const tags = useTagInput({
    value: models,
    onValueChange: (next) => onChange(next.join(',')),
    placeholder: t('Search or enter a model'),
    delimiter: modelSeparator,
    blurBehavior: 'add',
    addOnPaste: true,
    translations: {
      clearTriggerLabel: t('Clear all models'),
      deleteTagTriggerLabel: (model) => t('Remove {{model}}', {model}),
      tagAdded: (model) => t('Added {{model}}', {model}),
      tagsPasted: (items) =>
        t('Models pasted: {{count}}', {count: items.length}),
      tagEdited: (model) =>
        t('Editing {{model}}. Press Enter to save or Escape to cancel.', {
          model,
        }),
      tagUpdated: (model) => t('Updated model to {{model}}', {model}),
      tagDeleted: (model) => t('Removed {{model}}', {model}),
      tagSelected: (model) =>
        t('Selected {{model}}. Press Enter to edit or Delete to remove.', {
          model,
        }),
      noTagsSelected: t('No models selected'),
    },
  });

  const options = useMemo(() => {
    const chosen = new Set(models);
    const query = tags.inputValue.trim().toLowerCase();
    return (catalog ?? []).filter(
      (model) => !chosen.has(model) && model.toLowerCase().includes(query),
    );
  }, [catalog, models, tags.inputValue]);

  const expanded =
    open && tags.editingIndex === null && tags.highlightedIndex === null;
  const listId = `${tags.ids.input}-options`;
  const activeIndex = active === null ? -1 : options.indexOf(active);
  const activeId =
    expanded && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined;
  const {
    refs: {setReference, setFloating},
    floatingStyles,
  } = useFloating({
    open: expanded,
    placement: 'bottom-start',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(4),
      flip({padding: 8}),
      size({
        padding: 8,
        apply({rects, availableHeight, elements}) {
          Object.assign(elements.floating.style, {
            width: `${rects.reference.width}px`,
            maxHeight: `${Math.max(0, Math.min(240, availableHeight))}px`,
          });
        },
      }),
    ],
  });

  useEffect(() => {
    if (activeId)
      document.getElementById(activeId)?.scrollIntoView?.({block: 'nearest'});
  }, [activeId]);

  function showOptions() {
    setActive(null);
    setOpen(true);
  }

  function selectModel(model: string) {
    tags.addValue(model);
    tags.clearInputValue();
    setActive(null);
    tags.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || tags.highlightedIndex !== null) return;
    if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      tags.clearInputValue();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const start =
        !expanded || activeIndex < 0 ? (step === 1 ? -1 : 0) : activeIndex;
      if (options.length)
        setActive(options[(start + step + options.length) % options.length]!);
      return;
    }
    if (event.key === 'Enter') {
      if (expanded && activeIndex >= 0) {
        event.preventDefault();
        selectModel(options[activeIndex]!);
      } else if (!tags.inputValue.trim()) {
        event.preventDefault();
      }
      // TagInput commits other nonempty names, including custom models.
    }
  }

  const Chevron = expanded ? ChevronUpRegular : ChevronDownRegular;
  return (
    <TagInput.RootProvider value={tags} className="relative" block>
      <TagInput.Control ref={setReference}>
        <div
          className="flex max-h-41 min-w-0 flex-1 flex-wrap items-center gap-1 overflow-y-auto"
          onMouseDown={tags.handleControlMouseDown}
        >
          {models.map((model, index) => (
            <TagInput.Item key={model} index={index} value={model} />
          ))}
          <TagInput.Input
            aria-label="ChannelModelsInput"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={expanded}
            aria-controls={expanded ? listId : undefined}
            aria-activedescendant={activeId}
            className={tags.inputValue ? 'basis-48' : undefined}
            onFocus={showOptions}
            onClick={showOptions}
            onChange={showOptions}
            onBlur={() => setOpen(false)}
            onKeyDown={handleKeyDown}
            onPaste={(event) => {
              // A single-line input strips line breaks before the component sees them.
              const text = event.clipboardData.getData('text/plain');
              if (!/[\r\n]/.test(text)) return;
              event.preventDefault();
              tags.setValue(
                modelNames([value, tags.inputValue, text].join(',')),
              );
              tags.clearInputValue();
            }}
          />
        </div>
        <div className="flex shrink-0 items-center">
          <TagInput.ClearTrigger
            type="button"
            style={{position: 'static', translate: 'none'}}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('Model options')}
            aria-expanded={expanded}
            aria-controls={expanded ? listId : undefined}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              tags.focus();
              setActive(null);
              setOpen(!expanded);
            }}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
          >
            <Chevron aria-hidden="true" className="size-4" />
          </button>
        </div>
      </TagInput.Control>
      {expanded && (
        <div
          ref={setFloating}
          style={floatingStyles}
          id={listId}
          role="listbox"
          aria-label={t('Suggested models')}
          aria-busy={isLoading}
          onMouseDown={(event) => event.preventDefault()}
          className="z-50 overflow-y-auto overscroll-contain rounded-lg border border-line bg-surface p-1 shadow-floating"
        >
          {options.length === 0 && (
            <div
              role="presentation"
              className="px-2.5 py-2 text-sm text-ink-muted"
            >
              {isLoading
                ? t('Loading...')
                : t('No matches. Press Enter to add a custom model.')}
            </div>
          )}
          {options.map((model, index) => (
            <div
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              key={model}
              onClick={() => selectModel(model)}
              className="flex min-h-8 cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-sm text-ink hover:bg-hover aria-selected:bg-accent-muted aria-selected:text-accent"
            >
              <span className="break-all">{model}</span>
              <AddRegular
                aria-hidden="true"
                className="size-4 shrink-0 text-ink-muted"
              />
            </div>
          ))}
        </div>
      )}
    </TagInput.RootProvider>
  );
}
