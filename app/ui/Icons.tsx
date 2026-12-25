import type { ReactNode, SVGProps } from 'react';

export function Icon({ name, className }: { name: string; className?: string }) {
  return (
    <svg className={className} aria-hidden="true">
      <use href={`#i-${name}`} />
    </svg>
  );
}

function Symbol({ id, children, ...props }: { id: string; children: ReactNode } & SVGProps<SVGSVGElement>) {
  return (
    <symbol id={`i-${id}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      {children}
    </symbol>
  );
}

export function Sprite() {
  return (
    <svg className="sprite" xmlns="http://www.w3.org/2000/svg">
      <Symbol id="shield"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" /><path d="m9 12 2 2 4-4" /></Symbol>
      <Symbol id="lock"><rect x="4" y="10" width="16" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></Symbol>
      <Symbol id="unlock"><rect x="4" y="10" width="16" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 7.5-2" /></Symbol>
      <Symbol id="key"><circle cx="8" cy="15" r="4" /><path d="m10.8 12.2 8-8M17 5l2 2M14 8l2 2" /></Symbol>
      <Symbol id="file"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6M8 13h8M8 17h6" /></Symbol>
      <Symbol id="grid"><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></Symbol>
      <Symbol id="star"><path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.9L12 17.8 5.8 21l1.2-6.9-5-4.9 6.9-1Z" /></Symbol>
      <Symbol id="search"><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></Symbol>
      <Symbol id="plus"><path d="M12 5v14M5 12h14" /></Symbol>
      <Symbol id="eye"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></Symbol>
      <Symbol id="eyeoff"><path d="m3 3 18 18M10.6 10.7a2 2 0 0 0 2.8 2.8M9.9 5.2A9.7 9.7 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.1 3.8M6.2 6.3A17 17 0 0 0 2 12s3.6 7 10 7a9.8 9.8 0 0 0 4-.8" /></Symbol>
      <Symbol id="copy"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></Symbol>
      <Symbol id="x"><path d="M18 6 6 18M6 6l12 12" /></Symbol>
      <Symbol id="edit"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></Symbol>
      <Symbol id="trash"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5" /></Symbol>
      <Symbol id="logout"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" /></Symbol>
      <Symbol id="finger"><path d="M12 2a9 9 0 0 0-9 9v3M21 12a9 9 0 0 0-4-7.5M5 12a7 7 0 0 1 14 0v2M8 12a4 4 0 0 1 8 0v4M12 12v6M12 20a8 8 0 0 0 5-1.8M8.5 18.5A8 8 0 0 1 5 16" /></Symbol>
      <Symbol id="check"><path d="m4 12 5 5L20 6" /></Symbol>
      <Symbol id="chev"><path d="m9 18 6-6-6-6" /></Symbol>
      <Symbol id="down"><path d="m6 9 6 6 6-6" /></Symbol>
      <Symbol id="clock"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></Symbol>
      <Symbol id="link"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></Symbol>
      <Symbol id="tag"><path d="M20.6 13.4 12 22l-9-9V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" /><circle cx="7.5" cy="7.5" r="1.5" /></Symbol>
      <Symbol id="spark"><path d="m12 2 1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8Z" /></Symbol>
      <Symbol id="warn"><path d="M12 9v4M12 17h.01" /><path d="M10.3 3.9 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /></Symbol>
      <Symbol id="history"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 2" /></Symbol>
      <Symbol id="restore"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></Symbol>
      <Symbol id="download"><path d="M12 3v12M7 10l5 5 5-5" /><path d="M5 21h14" /></Symbol>
      <Symbol id="help"><circle cx="12" cy="12" r="9.5" /><path d="M9 9a3 3 0 1 1 4.5 2.6C12.4 12.2 12 12.7 12 14M12 17h.01" /></Symbol>
      <Symbol id="upload"><path d="M12 21V9M7 14l5-5 5 5" /><path d="M5 3h14" /></Symbol>
      <Symbol id="settings"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21h-4v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3v-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.3 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.6V3h4v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.1v4h-.1a1.7 1.7 0 0 0-1.6 1Z" /></Symbol>
      <Symbol id="refresh"><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5M3 21v-5h5" /></Symbol>
      <Symbol id="github" fill="currentColor" stroke="none"><path d="M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11.1 11.1 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68.41.35.78 1.05.78 2.12 0 1.53-.01 2.76-.01 3.14 0 .31.21.67.8.56A10.51 10.51 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z" /></Symbol>
    </svg>
  );
}
