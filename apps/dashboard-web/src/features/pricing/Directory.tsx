import {type ReactNode} from 'react';
import {Link} from 'react-router';
import {Button} from '@gamecrafters/base-ui/react';
import {
  ArrowSortRegular,
  CubeMultipleRegular,
  GavelRegular,
  ImageRegular,
  MicRegular,
  TextTRegular,
  VideoRegular,
  SoundWaveCircleRegular,
} from '@gamecrafters/base-ui-icons';
import {useTranslation} from '@/stores/locale';
import {modalities, prettyName, type Modality} from './directoryData';
import './directory.css';

const icons = {
  text: TextTRegular,
  image: ImageRegular,
  video: VideoRegular,
  speech: SoundWaveCircleRegular,
  decisions: GavelRegular,
  embeddings: CubeMultipleRegular,
  rerank: ArrowSortRegular,
  transcription: MicRegular,
};

export function ModelIcon({author}: {author: string}) {
  return (
    <span aria-hidden="true" className="dir-icon">
      {author.slice(0, 1).toUpperCase()}
    </span>
  );
}

export function ModelLink({id, children}: {id: string; children: ReactNode}) {
  return (
    <Link to={`/models/detail/${encodeURIComponent(id)}`}>{children}</Link>
  );
}

export function ModalityIcon({type}: {type: string}) {
  const Icon = icons[type as Modality] ?? TextTRegular;
  return <Icon size={16} />;
}

export function ModalityTabs({
  selected,
  change,
  counts,
}: {
  selected: string;
  change: (v: Modality | 'all') => void;
  counts?: Record<string, number>;
}) {
  const {t} = useTranslation();
  const tabs =
    counts && Object.values(counts).some(Boolean)
      ? modalities.filter((m) => counts[m] || m === selected)
      : modalities;
  return (
    <div className="dir-tabs" aria-label={t('Model types')} role="group">
      <button
        className="gc-nav-pill"
        data-active={selected === 'all'}
        aria-pressed={selected === 'all'}
        onClick={() => change('all')}
      >
        {t('All')}
      </button>
      {tabs.map((type) => (
        <button
          key={type}
          className="gc-nav-pill"
          data-active={type === selected}
          aria-pressed={type === selected}
          onClick={() => change(type)}
        >
          <ModalityIcon type={type} />
          {t(prettyName(type))} {counts && <span>{counts[type] ?? 0}</span>}
        </button>
      ))}
    </div>
  );
}

export function DirectoryNotice({
  loading,
  error,
  retry,
  children,
}: {
  loading?: boolean;
  error?: unknown;
  retry?: () => void;
  children: ReactNode;
}) {
  const {t} = useTranslation();
  return (
    <div className="gc-editorial-card dir-notice" role="status">
      {loading ? (
        t('Loading...')
      ) : error ? (
        <>
          {t('Unable to load data.')}{' '}
          {retry && (
            <Button size="small" onClick={retry}>
              {t('Retry')}
            </Button>
          )}
        </>
      ) : (
        children
      )}
    </div>
  );
}
