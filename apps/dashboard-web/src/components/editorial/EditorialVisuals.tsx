import type {
  PlateMotif,
  PlateTone,
} from '@/components/editorial/editorialTypes';

interface IconProps {
  className?: string;
}

export function ChevronDownIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M5.75 7.75 10 12l4.25-4.25" />
    </svg>
  );
}

export function ArrowRightIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M4.25 10h11.5M11.25 5.5 15.75 10l-4.5 4.5" />
    </svg>
  );
}

export function ArrowLeftIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M15.75 10H4.25M8.75 5.5 4.25 10l4.5 4.5" />
    </svg>
  );
}

export function ArrowUpRightIcon({className = 'h-3.5 w-3.5'}: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M4.5 11.5 11.5 4.5M5.75 4.5h5.75v5.75" />
    </svg>
  );
}

export function SearchIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="9" cy="9" r="5.25" />
      <path d="m13 13 3.25 3.25" />
    </svg>
  );
}

export function CloseIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={className}
    >
      <path d="m5.25 5.25 9.5 9.5M14.75 5.25l-9.5 9.5" />
    </svg>
  );
}

export function PlusIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M10 4.5v11M4.5 10h11" />
    </svg>
  );
}

export function SparkIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M10 2.25c.35 3.6 1.65 6.4 7.75 7.75-6.1 1.35-7.4 4.15-7.75 7.75-.35-3.6-1.65-6.4-7.75-7.75 6.1-1.35 7.4-4.15 7.75-7.75Z" />
    </svg>
  );
}

export function CopyIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="7" y="7" width="9.5" height="9.5" rx="2" />
      <path d="M13 7V5.5a2 2 0 0 0-2-2H5.5a2 2 0 0 0-2 2V11a2 2 0 0 0 2 2H7" />
    </svg>
  );
}

export function CheckIcon({className = 'h-4 w-4'}: IconProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="m4.25 10.5 3.75 3.75 7.75-8.25" />
    </svg>
  );
}

export function TinyDotsIcon() {
  return (
    <svg
      width="12"
      height="4"
      viewBox="0 0 12 4"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="2" cy="2" r="1.15" />
      <circle cx="6" cy="2" r="1.15" />
      <circle cx="10" cy="2" r="1.15" />
    </svg>
  );
}

const TONE_BG: Record<PlateTone, string> = {
  oat: 'bg-gc-oat',
  cactus: 'bg-gc-cactus',
  heather: 'bg-gc-heather',
  periwinkle: 'bg-gc-periwinkle',
  coral: 'bg-gc-coral',
  iris: 'bg-gc-iris',
};

/**
 * Archival technical diagram plate inspired by anthropic.com's compass, lattice,
 * and geometric engravings, drawn in fine #141413 ink over mineral paper tones.
 */
export function EditorialPlate(props: {
  tone: PlateTone;
  motif: PlateMotif;
  aspect?: 'portrait' | 'landscape';
}) {
  const aspect = props.aspect ?? 'portrait';
  const aspectClass = aspect === 'portrait' ? 'aspect-[4/5]' : 'aspect-[16/9]';

  return (
    <div
      aria-hidden="true"
      className={`relative flex w-full items-center justify-center overflow-hidden rounded-[6px] p-6 text-gc-slate select-none ${TONE_BG[props.tone]} ${aspectClass}`}
    >
      <span className="pointer-events-none absolute top-3 left-3 h-2.5 w-2.5 border-t border-l border-gc-slate/35" />
      <span className="pointer-events-none absolute top-3 right-3 h-2.5 w-2.5 border-t border-r border-gc-slate/35" />
      <span className="pointer-events-none absolute bottom-3 left-3 h-2.5 w-2.5 border-b border-l border-gc-slate/35" />
      <span className="pointer-events-none absolute right-3 bottom-3 h-2.5 w-2.5 border-r border-b border-gc-slate/35" />

      {props.motif === 'astrolabe' && (
        <svg viewBox="0 0 220 220" className="h-4/5 w-4/5" fill="none">
          <circle
            cx="110"
            cy="110"
            r="84"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeDasharray="3 3"
          />
          <circle
            cx="110"
            cy="110"
            r="64"
            stroke="currentColor"
            strokeWidth="1.25"
          />
          <ellipse
            cx="110"
            cy="110"
            rx="64"
            ry="24"
            transform="rotate(-28 110 110)"
            stroke="currentColor"
            strokeWidth="1.15"
          />
          <ellipse
            cx="110"
            cy="110"
            rx="64"
            ry="24"
            transform="rotate(32 110 110)"
            stroke="currentColor"
            strokeWidth="1.15"
          />
          <line
            x1="20"
            y1="110"
            x2="200"
            y2="110"
            stroke="currentColor"
            strokeWidth="0.9"
            opacity="0.55"
          />
          <line
            x1="110"
            y1="20"
            x2="110"
            y2="200"
            stroke="currentColor"
            strokeWidth="0.9"
            opacity="0.55"
          />
          <circle
            cx="110"
            cy="110"
            r="5"
            fill="#d97757"
            stroke="currentColor"
          />
          <circle cx="146" cy="79" r="3.5" fill="currentColor" />
          <circle
            cx="71"
            cy="136"
            r="3.5"
            fill="#faf9f5"
            stroke="currentColor"
          />
        </svg>
      )}

      {props.motif === 'lattice' && (
        <svg viewBox="0 0 220 220" className="h-4/5 w-4/5" fill="none">
          <g stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
            <polygon
              points="110,36 178,75 110,114 42,75"
              fill="#faf9f5"
              fillOpacity="0.45"
            />
            <polygon
              points="42,75 110,114 110,184 42,145"
              fill="currentColor"
              fillOpacity="0.06"
            />
            <polygon
              points="178,75 110,114 110,184 178,145"
              fill="currentColor"
              fillOpacity="0.14"
            />
            <line x1="76" y1="55.5" x2="144" y2="94.5" strokeDasharray="3 3" />
            <line x1="144" y1="55.5" x2="76" y2="94.5" strokeDasharray="3 3" />
            <polygon
              points="110,64 138,80 110,96 82,80"
              fill="#d97757"
              fillOpacity="0.85"
            />
          </g>
        </svg>
      )}

      {props.motif === 'frustum' && (
        <svg viewBox="0 0 220 220" className="h-4/5 w-4/5" fill="none">
          <g stroke="currentColor" strokeWidth="1.2">
            <circle cx="40" cy="110" r="4.5" fill="#d97757" />
            <line x1="40" y1="110" x2="182" y2="48" />
            <line x1="40" y1="110" x2="182" y2="172" />
            <line x1="40" y1="110" x2="182" y2="82" strokeDasharray="3 3" />
            <line x1="40" y1="110" x2="182" y2="138" strokeDasharray="3 3" />
            <polygon
              points="106,81 106,139 124,131 124,89"
              fill="#faf9f5"
              fillOpacity="0.55"
            />
            <polygon
              points="162,57 162,163 182,172 182,48"
              fill="currentColor"
              fillOpacity="0.08"
            />
          </g>
        </svg>
      )}

      {props.motif === 'waveform' && (
        <svg viewBox="0 0 220 220" className="h-4/5 w-4/5" fill="none">
          <line
            x1="24"
            y1="110"
            x2="196"
            y2="110"
            stroke="currentColor"
            strokeWidth="1"
            opacity="0.45"
          />
          <path
            d="M24 110 C 46 48, 68 172, 90 110 C 112 48, 134 172, 156 110 C 172 68, 184 134, 196 110"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M24 110 C 46 82, 68 138, 90 110 C 112 82, 134 138, 156 110 C 172 92, 184 124, 196 110"
            stroke="#d97757"
            strokeWidth="1.4"
            strokeDasharray="4 3"
          />
          <circle cx="90" cy="110" r="4" fill="#faf9f5" stroke="currentColor" />
          <circle
            cx="156"
            cy="110"
            r="4"
            fill="#d97757"
            stroke="currentColor"
          />
        </svg>
      )}

      {props.motif === 'dialogue' && (
        <svg viewBox="0 0 220 220" className="h-4/5 w-4/5" fill="none">
          <g stroke="currentColor" strokeWidth="1.2">
            <line x1="60" y1="62" x2="148" y2="62" />
            <line x1="60" y1="62" x2="104" y2="122" />
            <line x1="148" y1="62" x2="104" y2="122" />
            <line x1="104" y1="122" x2="66" y2="168" strokeDasharray="3 3" />
            <line x1="104" y1="122" x2="154" y2="168" />
            <rect x="44" y="48" width="32" height="26" rx="5" fill="#faf9f5" />
            <rect x="132" y="48" width="32" height="26" rx="5" fill="#faf9f5" />
            <rect x="86" y="109" width="36" height="26" rx="5" fill="#d97757" />
            <circle cx="66" cy="168" r="9" fill="#faf9f5" />
            <circle
              cx="154"
              cy="168"
              r="9"
              fill="currentColor"
              fillOpacity="0.16"
            />
          </g>
        </svg>
      )}

      {props.motif === 'realtime' && (
        <svg viewBox="0 0 220 220" className="h-4/5 w-4/5" fill="none">
          <circle
            cx="110"
            cy="110"
            r="74"
            stroke="currentColor"
            strokeWidth="1"
            opacity="0.35"
          />
          <circle
            cx="110"
            cy="110"
            r="50"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeDasharray="5 4"
          />
          <circle
            cx="110"
            cy="110"
            r="26"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <circle
            cx="110"
            cy="110"
            r="7"
            fill="#d97757"
            stroke="currentColor"
          />
          <path
            d="M110 36v18M110 166v18M36 110h18M166 110h18"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      )}
    </div>
  );
}
