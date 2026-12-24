export const defaultFilters = { tab: 'objects', q: '', scope: '', kind: '', expanded: false };
export type CatalogFilters = typeof defaultFilters;
/** Stored in the `catalog` software setting; `selected` is the active quick filter name ('' for none). */
/** `hiddenColumns` holds field keys (库.模式.表.字段) hidden inside expanded objects. */
export type QuickFilters = { order: string[]; hidden: string[]; hiddenColumns: string[]; bottom: string[]; presets: { name: string; filters: CatalogFilters; terms: string[] }[]; selected: string };

// Up to 1.1.0 these preferences lived in browser storage; they are moved to the database setting on first load.
const storageKey = 'mymeta-catalog-filters' + (new URLSearchParams(location.search).has('mock') ? '-mock' : '');

export function readLegacyQuickFilters(): QuickFilters | undefined {
  try {
    const text = localStorage.getItem(storageKey);
    return text ? parseQuickFilters(JSON.parse(text)) : undefined;
  } catch { return undefined; }
}

export function parseQuickFilters(value: unknown): QuickFilters {
  try {
    const saved = (value && typeof value === 'object' ? value : {}) as Partial<QuickFilters> & { pinned?: unknown };
    const presets = Array.isArray(saved.presets) ? saved.presets.flatMap(preset => {
      const filters = preset?.filters;
      const fields = Object.entries(defaultFilters);
      if (typeof preset?.name !== 'string' || !preset.name.trim() || !filters || !['objects', 'columns'].includes(filters.tab) ||
        !fields.every(([key, value]) => typeof filters[key as keyof CatalogFilters] === typeof value)) return [];
      const terms = Array.isArray(preset.terms) ? cleanKeys(preset.terms) : filters.q.trim() ? [filters.q.trim()] : [];
      return [{ name: preset.name, filters: { ...Object.fromEntries(fields.map(([key]) => [key, filters[key as keyof CatalogFilters]])), q: '' } as CatalogFilters, terms }];
    }) : [];
    const order = [...new Set([...cleanKeys(saved.pinned), ...cleanKeys(saved.order)])];
    // Without a stored choice the first quick filter is active, as before.
    const selected = typeof saved.selected === 'string' ? saved.selected : presets[0]?.name ?? '';
    return { order, hidden: cleanKeys(saved.hidden), hiddenColumns: cleanKeys(saved.hiddenColumns), bottom: cleanKeys(saved.bottom), presets, selected: presets.some(preset => preset.name === selected) ? selected : '' };
  } catch { return { order: [], hidden: [], hiddenColumns: [], bottom: [], presets: [], selected: '' }; }
}

const cleanKeys = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((key): key is string => typeof key === 'string' && !!key))] : [];

export function tableStructureTsv(table: string, tableComment: string, headers: string[], columns: {
  name: string; data_type: string; sample: string | null; is_deleted: number; is_sensitive?: number | null;
  comment?: string | null; meaning?: string | null;
  /** 注意事项 shown in the catalog (built from the field's rules). */
  field_notes?: string;
}[]) {
  // The first line is the table name and its comment (comment omitted when empty), above the field header.
  // Comments are the ones the catalog shows: a local edit (even an empty one) wins over the database comment.
  const rows = columns.filter(column => !column.is_deleted).map(column =>
    [column.name, column.data_type, column.meaning ?? column.comment ?? '', column.is_sensitive ? '' : column.sample ?? '', column.field_notes ?? '']);
  return [tableComment ? [table, tableComment] : [table], headers, ...rows].map(row => row.map(value => /[\t\r\n"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value).join('\t')).join('\n');
}

/** Pasted values: one per line, trimmed, blank lines and repeats dropped. */
export function ruleValues(text: string) {
  return [...new Set(text.split(/\r?\n/).map(value => value.trim()).filter(Boolean))];
}

type RuleText = { kind: string; value?: string | null; condition?: string | null; note?: string | null };

/**
 * Read-only 注意事项 of a field, built from its rules: 枚举值 / 过滤值 / 限定条件, then older note rules and the
 * field's own notes text (kept so nothing entered before rules took over is lost).
 */
export function fieldNotes(rules: RuleText[], names: Record<'valid' | 'invalid' | 'filter', string>, notes?: string | null) {
  const pick = (kind: string, field: 'value' | 'condition' | 'note') => rules.filter(rule => rule.kind === kind).map(rule => rule[field] || rule.condition || rule.note).filter((text): text is string => !!text);
  const parts = (['valid', 'invalid', 'filter'] as const).map(kind => {
    const items = pick(kind, kind === 'filter' ? 'condition' : 'value');
    return items.length ? `${names[kind]}：${items.join(kind === 'filter' ? '；' : '、')}` : '';
  });
  return [...parts, ...pick('note', 'note'), notes?.trim() ?? ''].filter(Boolean).join('\n');
}

export async function matchingObjects(loadPage: (page: number) => Promise<{ total: number; rows: { key: string; object_key?: string }[] }>) {
  const keys = new Set<string>();
  for (let page = 0; ; page++) {
    const data = await loadPage(page);
    for (const row of data.rows) keys.add(row.object_key ?? row.key);
    if (!data.rows.length || (page + 1) * 10 >= data.total) return keys;
  }
}

export function searchPattern(query: string): RegExp | undefined {
  const words = [...new Set(query.split(/\s+/).filter(Boolean))];
  if (!words.length) return;
  const literals = words.sort((a, b) => b.length - a.length).map(word => word.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
  return new RegExp('(' + literals.join('|') + ')', 'giu');
}

// Replace the visible ranks in place so filtering does not shuffle hidden objects.
export function moveObject<T extends { key: string }>(previous: string[], rows: T[], index: number, target: number) {
  if (index === target || !rows[index] || !rows[target]) return { order: previous, rows };
  const reordered = [...rows];
  const [moved] = reordered.splice(index, 1);
  reordered.splice(target, 0, moved);
  const prefix = reordered.slice(0, Math.max(index, target) + 1).map(row => row.key);
  const visible = new Set(prefix);
  let next = 0;
  const order = previous.map(key => visible.has(key) ? prefix[next++] : key);
  return { order: [...order, ...prefix.slice(next)], rows: reordered };
}
