import React from 'react';

// Line icons in the style the app already draws inline (archive-meeting-row.tsx):
// 24-unit viewBox, 2px stroke in currentColor, round caps. Decorative by default;
// the button around an icon carries its accessible name.

type IconProps = { size?: number } & Omit<React.SVGProps<SVGSVGElement>, 'width' | 'height'>;

function Icon({ size = 16, children, ...rest }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Icon>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <polyline points="20 6 9 17 4 12" />
    </Icon>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </Icon>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </Icon>
  );
}

// Six dots: the handle a row is dragged by.
export function GripIcon(props: IconProps) {
  return (
    <Icon {...props} fill="currentColor" stroke="none">
      <circle cx="9" cy="6" r="1.5" />
      <circle cx="15" cy="6" r="1.5" />
      <circle cx="9" cy="12" r="1.5" />
      <circle cx="15" cy="12" r="1.5" />
      <circle cx="9" cy="18" r="1.5" />
      <circle cx="15" cy="18" r="1.5" />
    </Icon>
  );
}

// A pocket dictaphone: cassette window on top, speaker grille below, side buttons.
export function DictaphoneIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <rect x="5" y="2" width="12" height="20" rx="2.5" />
      <path d="M17 5h1.5v6H17" />
      <rect x="7.5" y="4.5" width="7" height="5" rx="1" />
      <circle cx="9.75" cy="7" r="0.9" />
      <circle cx="12.25" cy="7" r="0.9" />
      <line x1="5" y1="12" x2="17" y2="12" />
      <g fill="currentColor" stroke="none">
        <circle cx="8.5" cy="15" r="0.8" />
        <circle cx="11" cy="15" r="0.8" />
        <circle cx="13.5" cy="15" r="0.8" />
        <circle cx="8.5" cy="18" r="0.8" />
        <circle cx="11" cy="18" r="0.8" />
        <circle cx="13.5" cy="18" r="0.8" />
      </g>
    </Icon>
  );
}

// Text formatting: an H for a heading, B for bold, a slanted I for italic, and a
// bulleted list.
export function HeadingIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M6 12h12" />
      <path d="M6 20V4" />
      <path d="M18 20V4" />
    </Icon>
  );
}

export function BoldIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8" />
    </Icon>
  );
}

export function ItalicIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <line x1="19" y1="4" x2="10" y2="4" />
      <line x1="14" y1="20" x2="5" y2="20" />
      <line x1="15" y1="4" x2="9" y2="20" />
    </Icon>
  );
}

export function ListIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
    </Icon>
  );
}
