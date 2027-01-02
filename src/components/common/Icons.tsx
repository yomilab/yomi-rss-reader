import React from 'react';

export interface IconProps extends React.SVGProps<SVGSVGElement> {
  sx?: React.CSSProperties;
  titleAccess?: string;
}

export type IconComponent = React.FC<IconProps>;

// Like the Settings glyphs, icons inherit their color and scale with text.
function icon(name: string, shape: React.ReactNode): IconComponent {
  const Icon: IconComponent = ({ sx, style, titleAccess, ...props }) => {
    const named = titleAccess || props['aria-label'] || props['aria-labelledby'];
    return (
      <svg
        viewBox="0 0 24 24"
        width="1em"
        height="1em"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        focusable="false"
        role={named ? 'img' : undefined}
        aria-hidden={named ? undefined : true}
        data-testid={`${name}Icon`}
        style={{ display: 'inline-block', flexShrink: 0, ...sx, ...style }}
        {...props}
      >
        {titleAccess && <title>{titleAccess}</title>}
        {shape}
      </svg>
    );
  };
  Icon.displayName = `${name}Icon`;
  return Icon;
}

const close = <path d="m6 6 12 12M18 6 6 18" />;
const chevronRight = <path d="m9 5 7 7-7 7" />;
const rss = <>
  <path d="M4 4a16 16 0 0 1 16 16M4 11a9 9 0 0 1 9 9" />
  <circle cx="5.5" cy="18.5" r="1.5" fill="currentColor" stroke="none" />
</>;

export const Add = icon('Add', <path d="M12 5v14M5 12h14" />);
export const ArrowBack = icon('ArrowBack', <path d="M20 12H4m7-7-7 7 7 7" />);
export const ChevronLeft = icon('ChevronLeft', <path d="m15 5-7 7 7 7" />);
export const ChevronRight = icon('ChevronRight', chevronRight);
export const ChevronRightRounded = icon('ChevronRightRounded', chevronRight);
export const KeyboardArrowDown = icon('KeyboardArrowDown', <path d="m5 9 7 7 7-7" />);
export const Close = icon('Close', close);
export const CloseRounded = icon('CloseRounded', close);
export const RssFeed = icon('RssFeed', rss);
export const RssFeedRounded = icon('RssFeedRounded', rss);

export const Archive = icon('Archive', (
  <path d="m4 7 2-3h12l2 3v13H4Zm2.6-1.6L5.5 7h13l-1.1-1.6ZM11 10v4H8l4 4 4-4h-3v-4Z" fill="currentColor" fillRule="evenodd" stroke="none" />
));
export const ArchiveOutlined = icon('ArchiveOutlined', <path d="m4 7 2-3h12l2 3v13H4Zm0 0h16m-8 3v7m-3-3 3 3 3-3" />);
export const Article = icon('Article', (
  <path d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2m2 4v2h10V7Zm0 4v2h10v-2Zm0 4v2h6v-2Z" fill="currentColor" fillRule="evenodd" stroke="none" />
));
export const ArticleOutlined = icon('ArticleOutlined', <>
  <rect x="3.5" y="3.5" width="17" height="17" rx="2" />
  <path d="M7 8h10M7 12h10M7 16h6" />
</>);
export const BookmarksRounded = icon('BookmarksRounded', (
  <path d="M7.5 6.5h9.8a1.7 1.7 0 0 1 1.7 1.7V21l-6.6-3.6L5.8 21V8.2a1.7 1.7 0 0 1 1.7-1.7Zm2-3h10c1.4 0 2.5 1.1 2.5 2.5v11.5" />
));
export const BrightnessAuto = icon('BrightnessAuto', (
  <path d="m12 2 3.1 3.1h4.4v4.4l3 2.5-3 2.6V19h-4.4L12 22l-3.1-3H4.5v-4.4l-3-2.6 3-2.5V5.1h4.4ZM8.5 16 12 8l3.5 8m-5.6-2.6h4.2" />
));
export const CheckCircleRounded = icon('CheckCircleRounded', <>
  <circle cx="12" cy="12" r="8.5" />
  <path d="m8 12 2.6 2.8 5.4-5.6" />
</>);
export const DarkMode = icon('DarkMode', <path d="M20.8 14A9 9 0 1 1 10 3.2 8 8 0 0 0 20.8 14Z" fill="currentColor" />);
export const EditOutlined = icon('EditOutlined', <path d="m4 16 11.5-11.5 4 4L8 20H4Zm9.8-9.8 4 4" />);
export const ErrorOutlineRounded = icon('ErrorOutlineRounded', <>
  <circle cx="12" cy="12" r="8.5" />
  <path d="M12 7.5v5.4" />
  <circle cx="12" cy="16.2" r="1.1" fill="currentColor" stroke="none" />
</>);
export const Inventory = icon('Inventory', <>
  <path d="M4.5 9h15v11h-15Z" />
  <rect x="3.5" y="4" width="17" height="5" rx="1" />
  <path d="M9 13h6" />
</>);
export const LightMode = icon('LightMode', <>
  <circle cx="12" cy="12" r="4" fill="currentColor" stroke="none" />
  <path d="M12 2.5v2.3m0 14.4v2.3M2.5 12h2.3m14.4 0h2.3M5.3 5.3l1.6 1.6m10.2 10.2 1.6 1.6m0-13.4-1.6 1.6M6.9 17.1l-1.6 1.6" />
</>);
export const LinkRounded = icon('LinkRounded', (
  <path d="m10 14 4-4m-6.5 1L5 13.5a4 4 0 0 0 5.5 5.5l2.4-2.4m-1.8-9.2L13.5 5a4 4 0 0 1 5.5 5.5l-2.4 2.4" />
));
export const ListAltRounded = icon('ListAltRounded', <>
  <rect x="4" y="3.5" width="16" height="17" rx="2" />
  <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
  <circle cx="8" cy="12" r="1" fill="currentColor" stroke="none" />
  <circle cx="8" cy="16" r="1" fill="currentColor" stroke="none" />
  <path d="M11 8h5m-5 4h5m-5 4h5" />
</>);
export const MarkEmailRead = icon('MarkEmailRead', (
  <path d="M11 19H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v6M3 7l9 6 9-6m-8 10.5 2.6 2.6 5.4-5.4" />
));
export const MarkEmailUnread = icon('MarkEmailUnread', <>
  <path d="M21 11.5V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h10M3 7l9 6 3-2" />
  <circle cx="19" cy="6" r="2.5" fill="currentColor" stroke="none" />
</>);
export const MoreVert = icon('MoreVert', <>
  <circle cx="12" cy="5.5" r="1.75" fill="currentColor" stroke="none" />
  <circle cx="12" cy="12" r="1.75" fill="currentColor" stroke="none" />
  <circle cx="12" cy="18.5" r="1.75" fill="currentColor" stroke="none" />
</>);
export const Refresh = icon('Refresh', <path d="M19 8a8 8 0 1 0 1 7m-1-11v4h-4" />);
export const Search = icon('Search', <>
  <circle cx="10.5" cy="10.5" r="6" />
  <path d="m15 15 5 5" />
</>);
export const Settings = icon('Settings', <>
  <path d="m10 3-.5 2.3-1.6.9-2.3-.7-2 3.4 1.7 1.7v1.8l-1.7 1.7 2 3.4 2.3-.7 1.6.9.5 2.3h4l.5-2.3 1.6-.9 2.3.7 2-3.4-1.7-1.7v-1.8l1.7-1.7-2-3.4-2.3.7-1.6-.9L14 3Z" />
  <circle cx="12" cy="11.5" r="2.5" />
</>);
export const Star = icon('Star', (
  <path d="m12 2.7 2.8 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.5l-5.7 3.1 1.1-6.5-4.7-4.6 6.5-.9Z" fill="currentColor" stroke="none" />
));
export const SystemUpdateAlt = icon('SystemUpdateAlt', <path d="M4 11v7h16v-7M3 21h18M12 3v10m-4-4 4 4 4-4" />);
export const UnfoldLessOutlined = icon('UnfoldLessOutlined', <path d="m7 4 5 5 5-5M7 20l5-5 5 5" />);
export const UnfoldMoreOutlined = icon('UnfoldMoreOutlined', <path d="m7 9 5-5 5 5M7 15l5 5 5-5" />);
