const PATHS: Record<string, string> = {
  rename: 'M11.5 2.5l2 2L6 12l-2.8.8L4 10l7.5-7.5zM10 4l2 2',
  stop: 'M8 14.5A6.5 6.5 0 108 1.5a6.5 6.5 0 000 13zM5.8 5.8h4.4v4.4H5.8z',
  reopen: 'M2.5 8a5.5 5.5 0 109.4-3.9M12.5 1.5v3h-3',
  remove: 'M2.5 4.5h11M6.5 4.5v-2h3v2M4 4.5l.6 9h6.8l.6-9M6.8 7v4M9.2 7v4',
  close: 'M3.5 3.5l9 9M12.5 3.5l-9 9',
  check: 'M3 8.5l3.2 3.2L13 4.8',
};

/** Line icons on a 16px grid, drawn in the current text colour. */
export function Icon({ name, size = 16 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** A square button that shows only an icon. The label is read by screen readers and shown on hover. */
export function IconButton({ icon, label, onClick, danger, on }: { icon: string; label: string; onClick: () => void; danger?: boolean; on?: boolean }) {
  return <button className={`ibtn${danger ? ' danger' : ''}${on ? ' on' : ''}`} aria-label={label} title={label} onClick={onClick}><Icon name={icon} /></button>;
}
