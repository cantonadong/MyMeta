import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, confirmBeforeLeaving, del, Page, post, toast } from './api';
import { go } from './App';
import { bytes, columnType, hms, isTemporary, label, number, utc } from './format';
import { t } from './i18n';
import { RuleEditor } from './ObjectPage';
import { Field, Modal } from './ui';
import { Icon } from './Icon';
import { Pagination } from './Pagination';
import { CatalogFilters, defaultFilters, fieldNotes, matchingObjects, ruleValues, moveObject, parseQuickFilters, QuickFilters, readLegacyQuickFilters, searchPattern, tableStructureTsv } from './catalogPreferences';

type OrderGroup = 'order' | 'bottom';

/** Loads `path` whenever it changes; keeps the previous rows visible while the next page loads. */
export function useApi<T>(path: string | null, version = 0) {
  const [state, setState] = useState<{ data?: T; loading: boolean; error?: string }>({ loading: true });
  useEffect(() => {
    if (!path) { setState({ loading: false }); return; }
    let live = true;
    setState(previous => ({ data: previous.data, loading: true }));
    api<T>(path, { cache: 'no-store' }).then(data => live && setState({ data, loading: false }), (error: Error) => live && setState({ loading: false, error: error.message }));
    return () => { live = false; };
  }, [path, version]);
  return state;
}

/** Empty / loading / error row for a table body. */
export function TableState({ columns, loading, error, empty }: { columns: number; loading: boolean; error?: string; empty: boolean }) {
  if (error) return <tr><td colSpan={columns} className="reports-empty"><p role="alert" className="source-error">{error}</p></td></tr>;
  if (loading && empty) return <tr><td colSpan={columns} className="reports-empty">{t('加载中…')}</td></tr>;
  if (empty) return <tr><td colSpan={columns} className="reports-empty">{t('暂无数据')}</td></tr>;
  return null;
}

export const openObject = (key: string, tab = '') => go('object?key=' + encodeURIComponent(key) + (tab ? '&tab=' + tab : ''));

type ObjectRow = { key: string; name: string; kind: string; comment: string | null; cn_name: string | null; description: string | null; props: Record<string, unknown>; is_deleted: number; fields?: string | null };
type ColumnRow = { key: string; name: string; data_type: string; props?: Parameters<typeof columnType>[1]; comment: string | null; meaning: string | null; sample: string | null; notes: string | null; is_deleted: number; is_sensitive?: number | null; object_key: string; object_name: string };

function loadCatalogPage(path: string, page: number, order: string[], hidden: string[], bottom: string[]) {
  const endpoint = `${path}&page=${page}`;
  const tail = new Set(bottom);
  const ranked = order.filter(key => !tail.has(key));
  return ranked.length || hidden.length || bottom.length
    ? post<Page<ObjectRow>>(endpoint, { order: ranked, hidden, bottom })
    : api<Page<ObjectRow>>(endpoint, { cache: 'no-store' });
}

// Filters survive navigating to an object and back.
let saved = defaultFilters;
// Quick filters and object order live in the `catalog` setting (database); this copy avoids a flash when returning to the page.
let savedQuick: QuickFilters | undefined;
let writes = Promise.resolve();
const emptyQuick: QuickFilters = { order: [], hidden: [], hiddenColumns: [], bottom: [], presets: [], selected: '' };

async function loadQuickFilters() {
  const settings = await api<{ catalog?: unknown }>('/api/settings', { cache: 'no-store' });
  if (settings.catalog) return parseQuickFilters(settings.catalog);
  const legacy = readLegacyQuickFilters();
  if (legacy) await post('/api/settings', { catalog: legacy }, 'PUT');
  return legacy ?? emptyQuick;
}

export function CatalogPage() {
  const [filters, setFilters] = useState(saved);
  const [q, setQ] = useState(saved.q);
  const [loadedQuick, setQuick] = useState(savedQuick);
  const [quickError, setQuickError] = useState<string>();
  const quick = loadedQuick ?? emptyQuick;
  const [name, setName] = useState<string>();
  const selectedPreset = quick.selected;
  const [presetDraft, setPresetDraft] = useState<(QuickFilters['presets'][number] & { originalName: string; filterText: string })[]>();
  const [sampleProgress, setSampleProgress] = useState<string>();
  const [sampleVersion, setSampleVersion] = useState(0);
  const [sampleVersions, setSampleVersions] = useState<Record<string, number>>({});
  const [version, setVersion] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [searchComments, setSearchComments] = useState(true);
  const [uncommented, setUncommented] = useState(false);
  const [displayVersion, setDisplayVersion] = useState(0);
  useEffect(() => {
    let live = true;
    loadQuickFilters().then(value => { savedQuick = value; if (live) setQuick(value); }, (error: Error) => live && setQuickError(error.message));
    return () => { live = false; };
  }, []);
  // Optimistic: the page updates at once and writes are sent in order, each carrying the full preferences.
  const saveQuick = (next: QuickFilters) => {
    if (!loadedQuick) return false;
    savedQuick = next;
    setQuick(next);
    writes = writes.then(() => post('/api/settings', { catalog: next }, 'PUT')).then(() => undefined, () => toast(t('无法保存目录设置')));
    return true;
  };
  const selectPreset = (value: string) => { if (value !== quick.selected) saveQuick({ ...quick, selected: value }); };
  const update = (change: Partial<CatalogFilters>) => setFilters(current => (saved = { ...current, ...change }));
  const preset = quick.presets.find(item => item.name === selectedPreset);
  const current = { ...(preset?.filters ?? filters), q: filters.q };
  const changeFilter = (change: Partial<CatalogFilters>) => {
    selectPreset('');
    update({ ...current, ...change });
  };
  const status = useApi<{ scopes: { label: string; profile: string; schema: string; display_name?: string | null }[] }>('/api/sync/status', version);
  const scopes = new Map((status.data?.scopes ?? []).filter(scope => scope.label).map(scope => [scope.label, scope.display_name || scope.label]));
  const scope = scopes.has(current.scope) ? current.scope : scopes.keys().next().value ?? '';
  const refresh = async () => {
    setSyncing(true);
    try {
      const target = status.data?.scopes.find(item => item.label === scope);
      if (!target) return;
      const runs = await post<{ status: string }[]>('/api/sync', { profile: target.profile, schema: target.schema, filter: {
        terms: fieldPreset ? [] : preset?.terms ?? [], fields: fieldPreset ? preset.terms : [], hidden: showHidden ? [] : quick.hidden,
      } });
      const failed = runs.filter(run => run.status !== 'ok').length;
      toast(failed ? t('同步完成，{0} 个范围失败', failed) : t('同步完成'));
    } catch (error) { toast((error as Error).message); }
    finally { setSyncing(false); setVersion(value => value + 1); }
  };
  // Each takes one key or a box-selected batch (in list order).
  const moveToTop = (keys: string[]) => {
    const moved = new Set(keys);
    const order = [...keys, ...quick.order.filter(item => !moved.has(item))];
    if (saveQuick({ ...quick, order, bottom: quick.bottom.filter(item => !moved.has(item)) })) setDisplayVersion(value => value + 1);
  };
  const setBottom = (keys: string[], on: boolean) => {
    const moved = new Set(keys);
    const bottom = [...quick.bottom.filter(item => !moved.has(item)), ...(on ? keys : [])];
    if (saveQuick({ ...quick, bottom })) setDisplayVersion(value => value + 1);
  };
  const setHidden = (keys: string[], hide: boolean) => {
    const moved = new Set(keys);
    const hidden = [...quick.hidden.filter(item => !moved.has(item)), ...(hide ? keys : [])];
    if (saveQuick({ ...quick, hidden })) {
      if (hide) setShowHidden(false);
      setDisplayVersion(value => value + 1);
    }
  };
  // Fields are filtered in the page, so hiding one does not reload the list or move the scroll position.
  const toggleHiddenColumn = (key: string) => {
    const hiddenColumns = quick.hiddenColumns.includes(key) ? quick.hiddenColumns.filter(item => item !== key) : [...quick.hiddenColumns, key];
    saveQuick({ ...quick, hiddenColumns });
  };
  const savePreset = () => {
    const title = name?.trim();
    if (!title || !scope) return;
    if (quick.presets.some(preset => preset.name === title)) { toast(t('已存在同名快筛')); return; }
    const terms = [...new Set([...(preset?.terms ?? []), q.trim()].filter(Boolean))];
    if (terms.length > 32) { toast(t('快筛最多包含 32 项搜索条件')); return; }
    if (saveQuick({ ...quick, presets: [...quick.presets, { name: title, filters: { ...current, q: '', scope }, terms }], selected: title })) setName(undefined);
  };
  useEffect(() => {
    const timer = setTimeout(() => setFilters(previous => previous.q === q ? previous : (saved = { ...previous, q })), 250);
    return () => clearTimeout(timer);
  }, [q]);
  // Field search keeps the object list: the keyword and field presets match field names, object presets keep matching object names.
  const fieldPreset = preset?.filters.tab === 'columns';
  const search = new URLSearchParams();
  if (filters.q.trim()) search.set('q', filters.q.trim());
  if (filters.q.trim() && !searchComments) search.set('no_comments', 'true');
  if (uncommented) search.set('uncommented', 'true');
  if (preset?.terms.length && !fieldPreset) search.set('terms', JSON.stringify(preset.terms));
  if (preset?.terms.length && fieldPreset) search.set('fields', JSON.stringify(preset.terms));
  // 更新表 and 读取示例 follow the scope, quick filter and hidden items, but not the object kind or the search box.
  const batchQuery = new URLSearchParams(preset?.terms.length ? { [fieldPreset ? 'fields' : 'terms']: JSON.stringify(preset.terms) } : {});
  batchQuery.set('scope', scope);
  const query = new URLSearchParams(search);
  for (const [key, value] of Object.entries({ scope, kind: current.kind })) query.set(key, value);
  const pending = q.trim() !== filters.q.trim();
  const path = `/api/objects?${query}`;
  const highlight = searchPattern(filters.q);
  const readSamples = () => confirmBeforeLeaving(async () => {
    setSampleProgress(t('读取示例…'));
    let failed = 0;
    let updated = 0;
    let skipped = 0;
    let refreshed = false;
    try {
      const keys = await matchingObjects(page => loadCatalogPage(`/api/objects?${batchQuery}`, page, [], showHidden ? [] : quick.hidden, []));
      let index = 0;
      // ponytail: one connection per object through the existing endpoint. Move to a server-side job if large batches need connection reuse or background execution.
      for (const key of keys) {
        setSampleProgress(t('读取示例 {0}/{1}', ++index, keys.size));
        try {
          const result = await post<{ updated: number; skipped?: boolean }>('/api/table-samples', { key, skip_recent: true });
          // Tables read within 30 days are skipped and keep their rows as they are.
          if (result.skipped) { skipped++; continue; }
          refreshed = true;
          setSampleVersions(previous => ({ ...previous, [key]: (previous[key] ?? 0) + 1 }));
          updated += result.updated;
        } catch { failed++; }
      }
      toast(keys.size ? t('读取完成，更新 {0} 个字段，跳过 {1} 个对象，{2} 个对象失败', updated, skipped, failed) : t('没有匹配的对象'));
    } catch (error) { toast((error as Error).message); }
    finally {
      if (refreshed) setSampleVersion(value => value + 1);
      setSampleProgress(undefined);
    }
  });
  const savePresetDraft = () => {
    if (!presetDraft) return;
    const names = presetDraft.map(item => item.name.trim());
    if (names.some(value => !value)) return;
    if (new Set(names).size !== names.length) { toast(t('已存在同名快筛')); return; }
    const presets = presetDraft.map(({ filters, filterText }, index) => ({
      name: names[index], filters, terms: [...new Set(filterText.split('\n').map(term => term.trim()).filter(Boolean))],
    }));
    if (presets.some(item => item.terms.length > 32)) { toast(t('快筛最多包含 32 项搜索条件')); return; }
    if (presets.some(item => new Set(item.terms.flatMap(term => term.split(/\s+/))).size > 64)) {
      toast(t('搜索关键词不能超过 64 个'));
      return;
    }
    const selected = names[presetDraft.findIndex(item => item.originalName === selectedPreset)] ?? '';
    if (saveQuick({ ...quick, presets, selected })) setPresetDraft(undefined);
  };
  const searchInput = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  useEffect(() => { scroll.current?.scrollTo(0, 0); }, [path, version]);
  // Objects box-selected together (2 or more); their row actions then apply to all of them.
  const [selection, setSelection] = useState<string[]>([]);
  const marquee = useMarqueeCopy(pageRef, scroll, keys => setSelection(current => keys.length || current.length ? keys : current));
  useEffect(() => {
    setSelection([]);
    if (scroll.current) clearMarks(scroll.current);
  }, [path, version, displayVersion, showHidden]);
  // Ctrl+A outside fields marks the loaded rows and copies every table name in the current result, in list order.
  const copyAll = useRef<() => void>();
  copyAll.current = () => {
    if (!scope || pending || !loadedQuick) return;
    for (const cell of scroll.current?.querySelectorAll('.catalog-table>tbody>tr[data-object-key]>td:is([data-column="name"],[data-column="kind"])') ?? []) cell.setAttribute('data-marquee', '');
    let count = 0;
    let empty = false;
    const names = (async () => {
      const all = new Set<string>();
      for (let index = 0; ; index++) {
        const data = await loadCatalogPage(path, index, quick.order, showHidden ? [] : quick.hidden, quick.bottom);
        for (const row of data.rows) all.add(nameLine(row.name, label(row.kind)));
        if (!data.rows.length || (index + 1) * 10 >= data.total) break;
      }
      count = all.size;
      // Rejecting leaves the clipboard as it was.
      if (!count) { empty = true; throw new Error('empty'); }
      return [...all].join('\n');
    })();
    copyText(names).then(() => toast(t('已复制 {0} 个表名', count)), () => toast(empty ? t('没有匹配的对象') : t('复制失败')));
  };
  useEffect(() => {
    const selectAll = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'a' || event.repeat) return;
      if (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable="true"]')) return;
      if (document.querySelector('dialog[open]')) return;
      copyAll.current?.();
    };
    document.addEventListener('keydown', selectAll);
    return () => document.removeEventListener('keydown', selectAll);
  }, []);
  return <main className="reports-page catalog-page" ref={pageRef}>
    {marquee && <div className="catalog-marquee" style={marquee} />}
    <header className="reports-heading"><h2>{t('数据目录')}</h2></header>
    <form className="catalog-search" role="search" onSubmit={event => { event.preventDefault(); update({ q }); }}>
      <div className="toolbar-row catalog-search-row">
        {scopes.size > 0 && <div className="segmented catalog-scopes" role="group" aria-label={t('范围')}>
          {[...scopes].map(([value, text]) => <button key={value} type="button" title={value} aria-pressed={scope === value}
            onClick={() => changeFilter({ scope: value })}>{text}</button>)}
        </div>}
        <div className="segmented catalog-kinds" role="group" aria-label={t('对象类型')}>
          {['', 'table', 'view', 'mv'].map(kind => <button key={kind} type="button" aria-pressed={current.kind === kind}
            onClick={() => changeFilter({ kind })}>{kind ? label(kind) : t('全部对象')}</button>)}
        </div>
        <label className="check"><input type="checkbox" checked={showHidden} onChange={event => {
          scroll.current?.scrollTo(0, 0);
          setShowHidden(event.target.checked);
        }} />{t('显示隐藏项')}</label>
        <label className="check"><input type="checkbox" checked={searchComments} onChange={event => setSearchComments(event.target.checked)} />{t('搜索注释')}</label>
        <label className="check"><input type="checkbox" checked={uncommented} onChange={event => setUncommented(event.target.checked)} />{t('未备注')}</label>
        <label className="check"><input type="checkbox" checked={current.expanded} onChange={event => changeFilter({ expanded: event.target.checked })} />{t('展开字段')}</label>
        <button type="button" disabled={!scope || syncing || sampleProgress !== undefined} onClick={refresh}>
          {syncing ? <><span className="busy-spinner" />{t('更新表…')}</> : t('更新表')}
        </button>
        <button type="button" disabled={!scope || syncing || sampleProgress !== undefined} onClick={readSamples}>
          {sampleProgress ? <><span className="busy-spinner" />{sampleProgress}</> : t('读取示例')}
        </button>
      </div>
      <div className="toolbar-row catalog-search-row catalog-presets">
        <div className="catalog-search-actions">
          <div className="catalog-search-field">
            <input ref={searchInput} className="search-input" type="search" value={q} onChange={event => setQ(event.target.value)} placeholder={t(searchComments ? '搜索表名、字段名或注释' : '搜索表名或字段名')} aria-label={t('搜索')} autoFocus />
            {q && <button type="button" className="catalog-search-clear icon-button" title={t('清除搜索')} aria-label={t('清除搜索')} onClick={() => {
              setQ('');
              update({ q: '' });
              searchInput.current?.focus();
            }}><Icon name="close" /></button>}
          </div>
          <button type="button" className="icon-button" disabled={!scope} title={t('保存为快筛')} aria-label={t('保存为快筛')} onClick={() => setName('')}><Icon name="add" /></button>
        </div>
        {quick.presets.length > 0 && <>
          <div className="segmented" role="group" aria-label={t('快速筛选')}>
            {quick.presets.map(preset => <button key={preset.name} type="button" aria-pressed={selectedPreset === preset.name}
              onClick={() => selectPreset(selectedPreset === preset.name ? '' : preset.name)}>{preset.name}</button>)}
          </div>
          <button type="button" className="icon-button" title={t('管理快筛')} aria-label={t('管理快筛')}
            onClick={() => setPresetDraft(quick.presets.map(item => ({ ...item, originalName: item.name, filterText: item.terms.join('\n') })))}><Icon name="edit" /></button>
        </>}
      </div>
    </form>
    <div className="catalog-scroll" ref={scroll}>
      {scope && !pending && loadedQuick ? <CatalogResults key={`${path}:${version}`} path={path} expanded={current.expanded} displayVersion={displayVersion}
        root={scroll} order={quick.order} moveToTop={moveToTop} sampleVersions={sampleVersions} selection={selection} loadAll={!!preset}
        hidden={quick.hidden} showHidden={showHidden} setHidden={setHidden}
        hiddenColumns={quick.hiddenColumns} toggleHiddenColumn={toggleHiddenColumn}
        bottom={quick.bottom} setBottom={setBottom} highlight={highlight}
        saveOrder={(keys, group) => saveQuick({ ...quick, [group]: keys })} />
        : <table className="reports-table catalog-table"><CatalogHead objects /><tbody>
          <TableState columns={5} loading={pending || status.loading || !loadedQuick} error={quickError ?? (scope ? undefined : status.error)} empty />
        </tbody></table>}
    </div>
    {name !== undefined && <Modal title={t('保存为快筛')} onClose={() => setName(undefined)}
      actions={<button type="submit" form="catalog-preset-name" className="primary" disabled={!name.trim()}>{t('保存')}</button>}>
      <form id="catalog-preset-name" onSubmit={event => { event.preventDefault(); savePreset(); }}>
        <Field label={t('快筛名称')}><input autoFocus autoComplete="off" maxLength={60} value={name} onChange={event => setName(event.target.value)} /></Field>
      </form>
    </Modal>}
    {presetDraft && <Modal title={t('管理快筛')} onClose={() => setPresetDraft(undefined)}
      actions={<button type="submit" form="catalog-preset-manage" className="primary">{t('保存')}</button>}>
      <form id="catalog-preset-manage" onSubmit={event => { event.preventDefault(); savePresetDraft(); }}>
        {presetDraft.map((item, index) => <div key={item.originalName}>
          <div className="catalog-preset-edit">
          <input aria-label={t('快筛名称') + ' · ' + item.originalName} required maxLength={60} value={item.name} onChange={event => {
            setPresetDraft(presetDraft.map((entry, position) => position === index ? { ...entry, name: event.target.value } : entry));
          }} />
          {[-1, 1].map(step => <button key={step} type="button" disabled={!presetDraft[index + step]}
            title={t(step < 0 ? '上移' : '下移')} aria-label={t(step < 0 ? '上移' : '下移') + ' · ' + item.originalName} onClick={() => {
              const reordered = [...presetDraft];
              reordered.splice(index, 1);
              reordered.splice(index + step, 0, item);
              setPresetDraft(reordered);
            }}>{step < 0 ? '↑' : '↓'}</button>)}
          <button type="button" className="report-delete" onClick={() => setPresetDraft(presetDraft.filter(entry => entry !== item))}>{t('删除')}</button>
          </div>
          <Field label={t('过滤值（每行一项）')}>
            <textarea rows={2} value={item.filterText} onChange={event => {
              setPresetDraft(presetDraft.map((entry, position) => position === index ? { ...entry, filterText: event.target.value } : entry));
            }} />
          </Field>
        </div>)}
      </form>
    </Modal>}
  </main>;
}

function CatalogHead({ objects, fields, nested, sampleAction }: { objects?: boolean; fields?: boolean; nested?: boolean; sampleAction?: React.ReactNode }) {
  return <thead>{objects
    ? <tr><th>{t('名称')}</th>{fields && <th>{t('字段')}</th>}<th>{t('类型')}</th><th>{t('注释')}</th><th>{t('行数')}</th><th>{t('大小')}</th></tr>
    : <tr>{!nested && <th>{t('所在对象')}</th>}<th>{t('字段')}</th><th>{t('类型')}</th><th>{t('注释')}</th><th><div className="catalog-sample-head">{t('示例值')}{sampleAction}</div></th><th>{t('注意事项')}</th><th>{t('规则')}</th></tr>}
  </thead>;
}

function CatalogResults({ path, expanded, root, order, moveToTop, hidden, showHidden, setHidden, hiddenColumns, toggleHiddenColumn, bottom, setBottom, saveOrder, highlight, sampleVersions, displayVersion, selection, loadAll }: {
  path: string; expanded: boolean; root: React.RefObject<HTMLDivElement>; displayVersion: number;
  order: string[]; moveToTop: (keys: string[]) => void; saveOrder: (order: string[], group: OrderGroup) => boolean;
  hidden: string[]; showHidden: boolean; setHidden: (keys: string[], hide: boolean) => void;
  hiddenColumns: string[]; toggleHiddenColumn: (key: string) => void;
  bottom: string[]; setBottom: (keys: string[], on: boolean) => void;
  selection: string[];
  /** Load every matching object at once (quick filter active) instead of page by page. */
  loadAll: boolean;
  highlight?: RegExp;
  sampleVersions: Record<string, number>;
}) {
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<ObjectRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [ruleTarget, setRuleTarget] = useState<RuleTarget>();
  const [groupTarget, setGroupTarget] = useState<RuleTarget>();
  const [ruleVersions, setRuleVersions] = useState<Record<string, number>>({});
  const displayKey = `${displayVersion}:${showHidden}`;
  // The field column appears only when some loaded object matched by field name.
  const showFields = rows.some(row => row.fields);
  const loadedDisplay = useRef(displayKey);
  const scrollTop = useRef<number>();
  const end = useRef<HTMLDivElement>(null);
  const dragging = useRef<string>();
  const [drop, setDrop] = useState<{ key: string; after: boolean }>();
  const hiddenKeys = new Set(hidden);
  const hiddenColumnKeys = useMemo(() => new Set(hiddenColumns), [hiddenColumns]);
  const bottomKeys = new Set(bottom);
  const visibleColumn = (column: ColumnRow) => !column.is_deleted && (showHidden || !hiddenColumnKeys.has(column.key));
  // A row action on a box-selected row applies to the whole selection, in list order.
  const batchKeys = new Set(selection.length > 1 ? selection : []);
  const targets = (row: ObjectRow) => batchKeys.has(row.key) ? rows.filter(item => batchKeys.has(item.key)) : [row];
  const copyNames = async (list: ObjectRow[]) => {
    try {
      await navigator.clipboard.writeText(list.map(item => item.name).join('\n'));
      toast(list.length > 1 ? t('已复制 {0} 个表名', list.length) : t('已复制'));
      for (const item of list) recordUsage(item.key);
    } catch { toast(t('复制失败')); }
  };
  const copyStructures = async (list: ObjectRow[]) => {
    try {
      await copyText(Promise.all(list.map(item => structureOf(item, visibleColumn))).then(tables => tables.join('\n\n')));
      toast(list.length > 1 ? t('已复制 {0} 个表结构', list.length) : t('已复制'));
      for (const item of list) recordUsage(item.key);
    } catch { toast(t('复制失败')); }
  };
  const groupFor = (key: string): OrderGroup => bottomKeys.has(key) ? 'bottom' : 'order';
  const finishDrag = () => { dragging.current = undefined; setDrop(undefined); };
  const move = (source: number, target: number) => {
    if (!rows[source] || !rows[target]) return;
    const group = groupFor(rows[source].key);
    if (group !== groupFor(rows[target].key)) return;
    const groupRows = rows.filter(row => groupFor(row.key) === group);
    const moved = moveObject(group === 'bottom' ? bottom : order, groupRows, groupRows.indexOf(rows[source]), groupRows.indexOf(rows[target]));
    if (moved.rows !== groupRows && saveOrder(moved.order, group)) {
      let index = 0;
      setRows(rows.map(row => groupFor(row.key) === group ? moved.rows[index++] : row));
    }
  };
  const dropTarget = (event: React.DragEvent<HTMLTableSectionElement>) => {
    const row = (event.target as Element).closest<HTMLTableRowElement>('tr[data-object-key]');
    const key = row?.dataset.objectKey;
    if (!dragging.current || !key || key === dragging.current || groupFor(key) !== groupFor(dragging.current)) return;
    const bounds = row.getBoundingClientRect();
    return { key, after: event.clientY >= bounds.top + bounds.height / 2 };
  };
  useEffect(() => { setExpandedRows({}); }, [expanded]);
  useEffect(() => {
    let live = true;
    const replace = loadedDisplay.current !== displayKey;
    const load = (index: number) => loadCatalogPage(path, index, order, showHidden ? [] : hidden, bottom);
    // A quick filter loads its whole result at once; otherwise pages load as the list scrolls.
    const everything = async () => {
      const first = await load(0);
      return [first, ...await Promise.all(Array.from({ length: Math.ceil(first.total / 10) - 1 }, (_, index) => load(index + 1)))];
    };
    if (replace) {
      setLoading(true);
      setError('');
    }
    (loadAll ? everything() : Promise.all(replace ? Array.from({ length: page + 1 }, (_, index) => load(index)) : [load(page)])).then(pages => {
      if (!live) return;
      if (loadAll) {
        loadedDisplay.current = displayKey;
        if (replace) scrollTop.current = root.current?.scrollTop;
        setRows(pages.flatMap(data => data.rows).filter((row, index, all) => all.findIndex(item => item.key === row.key) === index));
        setHasMore(false);
        setLoading(false);
        return;
      }
      if (replace) {
        loadedDisplay.current = displayKey;
        scrollTop.current = root.current?.scrollTop;
      }
      const incoming = pages.flatMap(data => data.rows);
      setRows(previous => {
        const merged = new Map((replace ? [] : previous).map(row => [row.key, row]));
        for (const row of incoming) if (!merged.has(row.key)) merged.set(row.key, row);
        return [...merged.values()];
      });
      setHasMore((page + 1) * 10 < pages[0].total);
      setLoading(false);
    }, (error: Error) => {
      if (!live) return;
      setError(error.message);
      setLoading(false);
    });
    return () => { live = false; };
    // Moves only affect loaded rows. The next page reads the latest order.
  }, [path, page, retry, displayKey, loadAll]);
  useLayoutEffect(() => {
    const viewport = root.current;
    const table = viewport?.querySelector('.catalog-table');
    if (table instanceof HTMLElement) {
      let longest = 0;
      const range = document.createRange();
      for (const name of table.querySelectorAll('.catalog-name-label>.report-name')) {
        range.selectNodeContents(name);
        longest = Math.max(longest, range.getBoundingClientRect().width);
      }
      table.style.setProperty('--catalog-name-width', `${Math.ceil(longest)}px`);
    }
    if (viewport && scrollTop.current !== undefined) viewport.scrollTop = scrollTop.current;
    scrollTop.current = undefined;
  }, [rows, root, highlight?.source]);
  useEffect(() => {
    const viewport = root.current;
    const table = viewport?.querySelector<HTMLTableElement>('.catalog-table');
    if (!viewport || !table?.tHead) return;
    const header = table.tHead;
    const groups = [...table.querySelectorAll<HTMLTableRowElement>('.catalog-expanded-row')].flatMap(fields => {
      const nested = fields.querySelector<HTMLTableElement>('.catalog-nested');
      const row = fields.previousElementSibling as HTMLTableRowElement;
      return nested?.tHead ? [{ fields, row, nested, head: nested.tHead }] : [];
    });
    if (!groups.length) return;
    let sticky: (typeof groups)[number] | undefined;
    const clear = () => {
      sticky?.row.style.removeProperty('--catalog-sticky-offset');
      sticky?.head.style.removeProperty('--catalog-sticky-offset');
    };
    const position = () => {
      const top = viewport.getBoundingClientRect().top + header.offsetHeight;
      for (const group of groups) {
        const { fields, row, nested, head } = group;
        const bounds = fields.getBoundingClientRect();
        if (bounds.bottom <= top || bounds.top - row.offsetHeight >= top) continue;
        // The bottom of the field header cannot move past the end of this field group.
        const offset = Math.max(0, Math.min(bounds.bottom - nested.getBoundingClientRect().top - head.offsetHeight, top - bounds.top + row.offsetHeight));
        if (sticky !== group) clear();
        row.style.setProperty('--catalog-sticky-offset', `${offset}px`);
        head.style.setProperty('--catalog-sticky-offset', `${offset}px`);
        sticky = group;
        return;
      }
      clear();
      sticky = undefined;
    };
    const observer = new ResizeObserver(position);
    observer.observe(viewport);
    observer.observe(header);
    for (const { fields, head, row } of groups) {
      observer.observe(fields);
      observer.observe(head);
      observer.observe(row);
    }
    viewport.addEventListener('scroll', position, { passive: true });
    position();
    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', position);
      clear();
    };
  }, [root, rows, expanded, expandedRows]);
  useEffect(() => {
    if (loading || error || !hasMore || !end.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      setLoading(true);
      setPage(p => p + 1);
    }, { root: root.current, rootMargin: '0px 0px 80px 0px' });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [loading, error, hasMore, root]);
  return <>
    <table className={'reports-table catalog-table' + (showFields ? ' catalog-field-search' : '')}>
      <CatalogHead objects fields={showFields} />
      <tbody onDragOver={event => {
        const target = dropTarget(event);
        if (target) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
        }
        setDrop(current => current?.key === target?.key && current?.after === target?.after ? current : target);
      }} onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(undefined);
      }} onDrop={event => {
        const target = dropTarget(event);
        if (target) {
          event.preventDefault();
          const source = rows.findIndex(row => row.key === dragging.current);
          const insertion = rows.findIndex(row => row.key === target.key) + Number(target.after);
          move(source, insertion - Number(source < insertion));
        }
        finishDrag();
      }}>
        <TableState columns={showFields ? 6 : 5} loading={loading} error={error || undefined} empty={!rows.length} />
        {rows.map((row, index) => <CatalogObject key={row.key} row={row} showFields={showFields} expanded={expandedRows[row.key] ?? expanded} openRules={setRuleTarget} openGroup={setGroupTarget} version={ruleVersions[row.key] ?? 0} batchSampleVersion={sampleVersions[row.key] ?? 0}
            onToggle={() => {
              if (!(expandedRows[row.key] ?? expanded)) recordUsage(row.key);
              setExpandedRows(current => ({ ...current, [row.key]: !(current[row.key] ?? expanded) }));
            }}
            highlight={highlight}
            batch={batchKeys.has(row.key) ? batchKeys.size : 0}
            onTop={() => moveToTop(targets(row).map(item => item.key))}
            hidden={hiddenKeys.has(row.key)} onHide={() => setHidden(targets(row).map(item => item.key), !hiddenKeys.has(row.key))}
            hiddenColumns={hiddenColumnKeys} showHidden={showHidden} toggleHiddenColumn={toggleHiddenColumn}
            bottom={bottomKeys.has(row.key)} onBottom={() => setBottom(targets(row).map(item => item.key), !bottomKeys.has(row.key))}
            onCopyName={() => copyNames(targets(row))} onCopyStructure={() => copyStructures(targets(row))}
            dropSide={drop?.key === row.key ? drop.after ? 'after' : 'before' : undefined}
            orderHandle={<button type="button" className="catalog-grip" draggable
              title={t('拖拽调整顺序，也可用方向键移动')} aria-label={t('调整对象顺序') + ' · ' + row.name} aria-keyshortcuts="ArrowUp ArrowDown"
              onDragStart={event => {
                dragging.current = row.key;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', row.key);
              }} onDragEnd={finishDrag} onKeyDown={event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                move(index, index + (event.key === 'ArrowUp' ? -1 : 1));
              }}>⠿</button>} />)}
      </tbody>
    </table>
    <div className="table-pagination" ref={end} aria-live="polite">
      {loading && rows.length > 0 && <span>{t('加载中…')}</span>}
      {error && <button onClick={() => { setError(''); setLoading(true); setRetry(n => n + 1); }}>{t('重试')}</button>}
    </div>
    {ruleTarget && <CatalogRules target={ruleTarget} onClose={() => setRuleTarget(undefined)} onChanged={() => setRuleVersions(versions => ({ ...versions, [ruleTarget.objectKey]: (versions[ruleTarget.objectKey] ?? 0) + 1 }))} />}
    {groupTarget && <GroupValues target={groupTarget} onClose={() => setGroupTarget(undefined)} onChanged={() => setRuleVersions(versions => ({ ...versions, [groupTarget.objectKey]: (versions[groupTarget.objectKey] ?? 0) + 1 }))} />}
  </>;
}

type RuleTarget = { objectKey: string; key: string; name: string };
type Rule = { id: number; target_key: string; kind: string; value?: string; condition?: string; note?: string };
type CatalogDetail = { columns: ColumnRow[]; rules: Rule[]; object?: { comment: string | null }; biz?: { description: string | null } | null };

/** Writes text that is still loading; ClipboardItem keeps the user gesture while the text loads. Rejects without writing when `text` rejects. */
async function copyText(text: Promise<string>) {
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
    const blob = text.then(value => new Blob([value], { type: 'text/plain' }));
    await Promise.all([blob, navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])]);
  } else {
    await navigator.clipboard.writeText(await text);
  }
}

/**
 * Counts a use (expand, copy name, copy structure); the server lists frequently used objects first.
 * The list is not re-sorted at once, so the row stays under the pointer; the order applies on the next load.
 */
const recordUsage = (key: string) => { post('/api/usage', { key }).catch(() => undefined); };

/** Table structure text of one object: name and comment, field header, visible fields. */
const structureOf = (row: { key: string; name: string }, visible: (column: ColumnRow) => boolean) =>
  api<CatalogDetail>('/api/object?key=' + encodeURIComponent(row.key), { cache: 'no-store' }).then(data =>
    tableStructureTsv(row.name, data.biz?.description ?? data.object?.comment ?? '', [t('字段名'), t('字段类型'), t('注释'), t('示例值'), t('注意事项')],
      data.columns.filter(visible).map(column => ({
        ...column,
        // Same text as the 注意事项 column, on one line so each field stays one spreadsheet row.
        field_notes: fieldNotes(data.rules.filter(rule => rule.target_key === column.key), ruleNames(), column.notes).replaceAll('\n', '；'),
      }))));

/** One copied line per object: name, tab, type, so it pastes into two spreadsheet columns. */
const nameLine = (name: string, kind: string) => name + '\t' + kind;

type Box = { left: number; top: number; width: number; height: number };

/** Marks cells as selected (box or Ctrl+A); cleared on the next press anywhere. */
const clearMarks = (root: Element) => { for (const cell of root.querySelectorAll('[data-marquee]')) cell.removeAttribute('data-marquee'); };

/**
 * Pressing in empty space left of or above the list and dragging draws a selection box. It selects the object rows and
 * the columns it covers; on release those cells are copied, tab-separated, one row per line. The list scrolls near its edges.
 */
function useMarqueeCopy(page: React.RefObject<HTMLElement>, scroll: React.RefObject<HTMLDivElement>, onSelect: (keys: string[]) => void) {
  const [box, setBox] = useState<Box>();
  useEffect(() => {
    const main = page.current;
    const viewport = scroll.current;
    if (!main || !viewport) return;
    let drag: { x: number; y: number; scrollTop: number; clientX: number; clientY: number; moved: boolean } | undefined;
    let frame = 0;
    const table = () => viewport.querySelector<HTMLTableElement>('.catalog-table');
    const rows = () => [...viewport.querySelectorAll<HTMLTableRowElement>('.catalog-table>tbody>tr[data-object-key]')];
    const update = () => {
      if (!drag) return;
      // The start point moves with the list, so the box keeps covering rows that scrolled away.
      const startY = drag.y - (viewport.scrollTop - drag.scrollTop);
      drag.moved ||= Math.abs(drag.clientX - drag.x) > 4 || Math.abs(drag.clientY - startY) > 4;
      if (!drag.moved) return;
      const left = Math.min(drag.x, drag.clientX), right = Math.max(drag.x, drag.clientX);
      const top = Math.min(startY, drag.clientY), bottom = Math.max(startY, drag.clientY);
      // Columns follow the header cells the box spans horizontally.
      const columns = [...table()?.tHead?.rows[0]?.cells ?? []].map(cell => {
        const bounds = cell.getBoundingClientRect();
        const covered = bounds.right > left && bounds.left < right;
        cell.toggleAttribute('data-marquee', covered);
        return covered;
      });
      for (const row of rows()) {
        const bounds = row.getBoundingClientRect();
        const inside = bounds.bottom > top && bounds.top < bottom;
        [...row.cells].forEach((cell, index) => cell.toggleAttribute('data-marquee', inside && !!columns[index]));
      }
      const area = main.getBoundingClientRect();
      const shownTop = Math.max(top, area.top);
      setBox({ left, top: shownTop, width: right - left, height: Math.max(0, Math.min(bottom, area.bottom) - shownTop) });
    };
    const autoScroll = () => {
      if (!drag) return;
      const bounds = viewport.getBoundingClientRect();
      const step = drag.clientY < bounds.top + 24 ? -12 : drag.clientY > bounds.bottom - 24 ? 12 : 0;
      if (drag.moved && step) viewport.scrollTop += step;
      frame = requestAnimationFrame(autoScroll);
    };
    const end = () => {
      cancelAnimationFrame(frame);
      drag = undefined;
      setBox(undefined);
    };
    const down = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target;
      // A row action of a selected row works on the selection, so the selection stays.
      if (target instanceof Element && target.closest('tr[data-batch] .catalog-row-action')) return;
      clearMarks(viewport);
      onSelect([]);
      const list = table()?.getBoundingClientRect();
      if (!list || !(target instanceof Element) || !main.contains(target) || target.closest('table,dialog,button,a,input,textarea,select,label')) return;
      // Only from left of the list or above its visible top (the table's own top scrolls out of view).
      if (event.clientX >= list.left && event.clientY >= Math.max(list.top, viewport.getBoundingClientRect().top)) return;
      event.preventDefault();
      drag = { x: event.clientX, y: event.clientY, scrollTop: viewport.scrollTop, clientX: event.clientX, clientY: event.clientY, moved: false };
      frame = requestAnimationFrame(autoScroll);
    };
    const move = (event: PointerEvent) => {
      if (!drag) return;
      drag.clientX = event.clientX;
      drag.clientY = event.clientY;
      update();
    };
    const up = () => {
      if (!drag) return;
      const moved = drag.moved;
      end();
      if (!moved) return;
      const selected = rows().filter(row => [...row.cells].some(cell => cell.hasAttribute('data-marquee')));
      const lines = selected.map(row => [...row.cells].filter(cell => cell.hasAttribute('data-marquee')))
        .map(cells => cells.map(cell => cell.dataset.copy ?? cell.innerText.trim()).join('\t'));
      if (!lines.length) return;
      if (selected.length > 1) onSelect(selected.map(row => row.dataset.objectKey!));
      navigator.clipboard.writeText(lines.join('\n')).then(() => toast(t('已复制 {0} 行', lines.length)), () => toast(t('复制失败')));
    };
    const cancel = () => { if (drag) { end(); clearMarks(viewport); } };
    document.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
    viewport.addEventListener('scroll', update, { passive: true });
    return () => {
      cancel();
      document.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
      viewport.removeEventListener('scroll', update);
    };
  }, [page, scroll]);
  return box;
}

function marked(text: string, pattern?: RegExp) {
  return pattern ? text.split(pattern).map((part, index) => index % 2 ? <mark className="catalog-match" key={index}>{part}</mark> : part) : text;
}

function CatalogObject({ row, showFields, expanded, openRules, openGroup, version, batchSampleVersion, onToggle, orderHandle, dropSide, onTop, hidden, onHide, hiddenColumns, showHidden, toggleHiddenColumn, bottom, onBottom, onCopyName, onCopyStructure, batch, highlight }: {
  row: ObjectRow; showFields: boolean; expanded: boolean;
  openRules: (target: RuleTarget) => void; openGroup: (target: RuleTarget) => void; version: number; batchSampleVersion: number; onToggle: () => void;
  orderHandle: React.ReactNode; dropSide?: 'before' | 'after';
  onTop: () => void;
  hidden: boolean; onHide: () => void;
  hiddenColumns: Set<string>; showHidden: boolean; toggleHiddenColumn: (key: string) => void;
  bottom: boolean; onBottom: () => void;
  onCopyName: () => void; onCopyStructure: () => void;
  /** Size of the box selection this row belongs to (0 when not selected); its actions then apply to all. */
  batch: number;
  highlight?: RegExp;
}) {
  const [reading, setReading] = useState(false);
  const [sampleVersion, setSampleVersion] = useState(0);
  const detailPath = '/api/object?key=' + encodeURIComponent(row.key);
  const detail = useApi<CatalogDetail>(expanded ? detailPath : null, version + sampleVersion + batchSampleVersion);
  // Hidden fields are left out of the list and the copied structure unless 显示隐藏项 is on.
  const visible = (column: ColumnRow) => !column.is_deleted && (showHidden || !hiddenColumns.has(column.key));
  const columns = detail.data?.columns.filter(visible) || [];
  const hasHiddenFields = [...hiddenColumns].some(key => key.startsWith(row.key + '.'));
  const count = row.props?.rows ?? row.props?.rows_estimate;
  const shortCount = typeof count === 'number' && count >= 999950 ? (count / 1000000).toFixed(1) + 'M'
    : typeof count === 'number' && count >= 1000 ? (count / 1000).toFixed(1) + 'K' : number(count);
  const scope = (text: string) => batch ? text + ' · ' + t('已选 {0} 个表', batch) : text;
  const topLabel = scope(t('移到顶部'));
  const hideLabel = scope(t(hidden ? '取消隐藏' : '隐藏'));
  const bottomLabel = scope(t(bottom ? '取消置底' : '移到底部'));
  const copyNameLabel = scope(t('复制表名'));
  const copyStructureLabel = scope(t('复制表结构'));
  const readSamples = async () => {
    setReading(true);
    try {
      const { updated } = await post<{ updated: number }>('/api/table-samples', { key: row.key });
      setSampleVersion(value => value + 1);
      toast(updated ? t('已读取 {0} 个字段的示例值', updated) : t('没有可更新的示例值'));
    } catch (error) { toast((error as Error).message); }
    finally { setReading(false); }
  };
  return <>
    <tr data-object-key={row.key} data-drop-side={dropSide} data-batch={batch ? '' : undefined} className={[row.is_deleted ? 'row-deleted' : '', hidden ? 'catalog-hidden' : ''].join(' ')} onClick={event => {
      if (event.target instanceof Element && !event.target.closest('button,a,input,textarea,select')) onToggle();
    }}>
      <td title={row.cn_name ? row.name + ' · ' + row.cn_name : row.name} data-copy={row.name} data-column="name">
        <div className="catalog-object-name">
          {orderHandle}
          <button className="catalog-disclosure" aria-expanded={expanded} aria-label={t(expanded ? '收起字段' : '展开字段') + ' · ' + row.name} onClick={onToggle}>{expanded ? '▾' : '▸'}</button>
          <div className="catalog-name-label">
            <button className="report-name" onClick={() => openObject(row.key)}>{marked(row.name, highlight)}</button>
            {hasHiddenFields && <span className="catalog-hidden-fields" title={t('有隐藏字段')} aria-label={t('有隐藏字段')}><Icon name="fields-hidden" /></span>}
            {isTemporary(row.name) && <span className="tag">{t('临时')}</span>}{row.is_deleted ? <span className="tag tag-danger">{t('已删除')}</span> : null}
          </div>
          <button type="button" className="catalog-row-action catalog-top icon-button" title={topLabel} aria-label={topLabel + ' · ' + row.name} onClick={onTop}>
            <Icon name="top" />
          </button>
          <button type="button" className="catalog-row-action catalog-hide icon-button" title={hideLabel} aria-label={hideLabel + ' · ' + row.name} onClick={onHide}>
            <Icon name={hidden ? 'view' : 'view-off'} />
          </button>
          <button type="button" className="catalog-row-action catalog-bottom icon-button" title={bottomLabel} aria-label={bottomLabel + ' · ' + row.name} onClick={onBottom}>
            <Icon name={bottom ? 'bottom-off' : 'bottom'} />
          </button>
          <button type="button" className="catalog-row-action icon-button" title={copyNameLabel} aria-label={copyNameLabel + ' · ' + row.name} onClick={onCopyName}><Icon name="copy" /></button>
          <button type="button" className="catalog-row-action icon-button" title={copyStructureLabel} aria-label={copyStructureLabel + ' · ' + row.name} onClick={onCopyStructure}>
            <Icon name="table" />
          </button>
        </div>
        {row.cn_name && <small className="catalog-cn muted">{row.cn_name}</small>}
      </td>
      {showFields && <td title={row.fields ?? ''} data-copy={row.fields ?? ''}>{row.fields && marked(row.fields, highlight)}</td>}
      <td data-copy={label(row.kind)} data-column="kind">{label(row.kind)}</td>
      <EditableCell rowKey={row.key} field="description" value={row.description} fallback={row.comment} labelText={t('注释')} usageKey={row.key} />
      <td title={number(count)} data-copy={typeof count === 'number' ? String(count) : ''}>{shortCount}</td>
      <td data-copy={typeof row.props?.size_bytes === 'number' ? bytes(row.props.size_bytes) : ''}>{bytes(row.props?.size_bytes)}</td>
    </tr>
    {expanded && <tr className="catalog-expanded-row"><td className="catalog-expanded" colSpan={showFields ? 6 : 5}>
      <table className="reports-table catalog-fields catalog-nested" aria-label={t('字段') + ' · ' + row.name}>
        <CatalogHead nested sampleAction={<button type="button" disabled={reading || detail.loading || !columns.length || !!row.is_deleted} onClick={readSamples}>
          {reading ? t('读取中…') : t('读取')}
        </button>} />
        <tbody>
          <TableState columns={6} loading={detail.loading} error={detail.error} empty={!columns.length} />
          {columns.map(column => <CatalogColumn key={column.key} row={column} parent={row.key} nested highlight={highlight} sampleVersion={sampleVersion + batchSampleVersion} openRules={openRules} openGroup={openGroup} rules={detail.data?.rules.filter(rule => rule.target_key === column.key)}
            hidden={hiddenColumns.has(column.key)} onHide={() => toggleHiddenColumn(column.key)} />)}
        </tbody>
        <tfoot><tr><td colSpan={5}>{t('对象规则')}</td><RulesCell rules={detail.data?.rules.filter(rule => rule.target_key === row.key)} onClick={() => openRules({ objectKey: row.key, key: row.key, name: row.name })} /></tr></tfoot>
      </table>
    </td></tr>}
  </>;
}

function CatalogColumn({ row, parent, nested, openRules, openGroup, rules, highlight, sampleVersion, hidden, onHide }: { row: ColumnRow; parent: string; nested?: boolean; openRules: (target: RuleTarget) => void; openGroup?: (target: RuleTarget) => void; rules?: Rule[]; highlight?: RegExp; sampleVersion?: number; hidden?: boolean; onHide?: () => void }) {
  const hideLabel = t(hidden ? '取消隐藏' : '隐藏');
  return <tr className={[row.is_deleted ? 'row-deleted' : '', hidden ? 'catalog-hidden' : ''].join(' ')}>
    {!nested && <td><button className="report-name" title={row.object_name} onClick={() => openObject(parent, 'columns')}>{row.object_name}</button></td>}
    <td title={row.name} data-copy={row.name}><div className="catalog-field-name">
      <span className="catalog-field-label">{marked(row.name, highlight)}</span>{row.is_deleted ? <span className="tag tag-danger">{t('已删除')}</span> : null}
      {openGroup && !row.is_deleted && <button type="button" className="catalog-field-action icon-button" title={t('分组统计')} aria-label={t('分组统计') + ' · ' + row.name}
        onClick={() => openGroup({ objectKey: parent, key: row.key, name: row.name })}>
        <Icon name="bar" />
      </button>}
      {onHide && <button type="button" className="catalog-field-action icon-button" title={hideLabel} aria-label={hideLabel + ' · ' + row.name} onClick={onHide}>
        <Icon name={hidden ? 'view' : 'view-off'} />
      </button>}
    </div></td><td title={row.data_type}>{columnType(row.data_type, row.props)}</td>
    <EditableCell rowKey={row.key} field="meaning" value={row.meaning} fallback={row.comment} labelText={t('注释')} usageKey={parent} />
    <EditableCell key={sampleVersion} rowKey={row.key} field="sample" value={row.sample} labelText={t('示例值')} />
    <FieldNotesCell rules={rules ?? []} notes={row.notes} />
    <td><button className="report-name" onClick={() => openRules({ objectKey: parent, key: row.key, name: row.name })} aria-label={t('编辑规则') + ' · ' + row.name}>{t('编辑规则')}</button></td>
  </tr>;
}

const ruleNames = () => ({ valid: t('枚举值'), invalid: t('过滤值'), filter: t('限定条件') });

/** Most values one GROUP BY reads (the server caps /api/sample at 200). */
const GROUP_LIMIT = 200;
type GroupValue = { value: string | null; count: number | null };

/**
 * GROUP BY one field as a two-column table (value, row count descending), 10 rows a page. Rows are ticked one by one
 * (Shift for a range), by dragging a box over them (Ctrl / Shift keeps the earlier ticks) or a whole page from the
 * header box; ticks on other pages are kept. Ticked values are added as 枚举值 or 过滤值; NULL is stored as the value NULL.
 */
function GroupValues({ target, onClose, onChanged }: { target: RuleTarget; onClose: () => void; onChanged: () => void }) {
  const [version, setVersion] = useState(0);
  const detail = useApi<CatalogDetail>('/api/object?key=' + encodeURIComponent(target.objectKey), version);
  const [values, setValues] = useState<GroupValue[]>();
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [box, setBox] = useState<Box>();
  const [saving, setSaving] = useState(false);
  const [page, setPage] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; base: Set<number>; moved: boolean; pointer: number }>();
  const skipClick = useRef(false);
  const anchor = useRef<number>();
  // Seconds the GROUP BY has run; ticks while it runs and stays as the final duration.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    let live = true;
    const started = Date.now();
    const tick = () => setElapsed(Math.floor((Date.now() - started) / 1000));
    const timer = window.setInterval(tick, 1000);
    const finish = () => { window.clearInterval(timer); setElapsed((Date.now() - started) / 1000); };
    // Closing the dialog aborts the request, so the server drops the query instead of running it up to 10 minutes.
    const abort = new AbortController();
    api<GroupValue[]>('/api/sample', { method: 'POST', body: JSON.stringify({ key: target.key, n: GROUP_LIMIT }), signal: abort.signal })
      .then(rows => { if (live) { finish(); setValues(rows); } }, (failure: Error) => { if (live) { finish(); setError(failure.message); } });
    return () => { live = false; window.clearInterval(timer); abort.abort(); };
  }, [target.key]);
  const duration = t('耗时 {0}', hms(elapsed));
  const ruleValue = (item: GroupValue) => item.value ?? 'NULL';
  const kinds = new Map<string, Set<string>>();
  for (const rule of detail.data?.rules ?? []) {
    if (rule.target_key !== target.key || (rule.kind !== 'valid' && rule.kind !== 'invalid') || rule.value == null) continue;
    kinds.set(rule.value, (kinds.get(rule.value) ?? new Set()).add(rule.kind));
  }
  const names = ruleNames();
  // The header box ticks or clears only the rows on this page.
  const pageIndexes = (values ?? []).slice(page * 10, page * 10 + 10).map((_, offset) => page * 10 + offset);
  const pageTicked = pageIndexes.filter(index => selected.has(index)).length;
  // Position inside the table wrapper, so the drawn box and the rows share one coordinate space.
  const point = (event: React.PointerEvent) => {
    const bounds = list.current!.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  };
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    skipClick.current = false;
    if (event.button !== 0 || !values?.length || (event.target as Element).closest('thead')) return;
    event.preventDefault();
    const { x, y } = point(event);
    drag.current = { x, y, base: event.ctrlKey || event.metaKey || event.shiftKey ? new Set(selected) : new Set(), moved: false, pointer: event.pointerId };
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || !list.current) return;
    const { x, y } = point(event);
    if (!current.moved && Math.abs(x - current.x) <= 4 && Math.abs(y - current.y) <= 4) return;
    if (!current.moved) { current.moved = true; list.current.setPointerCapture(current.pointer); }
    const area = { left: Math.min(x, current.x), top: Math.min(y, current.y), width: Math.abs(x - current.x), height: Math.abs(y - current.y) };
    setBox(area);
    // A row is ticked when the box overlaps it vertically, wherever the box is horizontally.
    const origin = list.current.getBoundingClientRect().top;
    const next = new Set(current.base);
    list.current.querySelectorAll<HTMLElement>('tr[data-index]').forEach(row => {
      const bounds = row.getBoundingClientRect();
      if (bounds.top - origin < area.top + area.height && bounds.bottom - origin > area.top) next.add(Number(row.dataset.index));
    });
    setSelected(next);
  };
  const onPointerUp = () => {
    if (drag.current?.moved) skipClick.current = true;
    drag.current = undefined;
    setBox(undefined);
  };
  const pick = (index: number, range: boolean) => {
    if (skipClick.current) { skipClick.current = false; return; }
    setSelected(current => {
      const next = new Set(current);
      if (range && anchor.current !== undefined) {
        for (let i = Math.min(anchor.current, index); i <= Math.max(anchor.current, index); i++) next.add(i);
      } else if (!next.delete(index)) next.add(index);
      return next;
    });
    if (!range) anchor.current = index;
  };
  const add = async (kind: 'valid' | 'invalid') => {
    const fresh = [...new Set([...selected].sort((a, b) => a - b).map(index => ruleValue(values![index])))].filter(value => !kinds.get(value)?.has(kind));
    if (!fresh.length) { toast(t('所选值都已是{0}', names[kind])); return; }
    setSaving(true);
    let added = 0;
    try {
      for (const value of fresh) { await post('/api/m/rule', { target_key: target.key, kind, value }, 'PUT'); added++; }
      toast(t('已添加 {0} 条', added));
      setSelected(new Set());
    } catch (failure) { toast((failure as Error).message); }
    finally {
      setSaving(false);
      if (added) { setVersion(v => v + 1); onChanged(); recordUsage(target.objectKey); }
    }
  };
  return <Modal wide title={target.name + ' · ' + t('分组统计')} onClose={onClose} actions={<button onClick={onClose}>{t('关闭')}</button>}>
    {error && <p role="alert" className="source-error">{error} · {duration}</p>}
    {!values && !error && <p className="source-hint" aria-live="polite">{t('查询中… 已耗时 {0}', hms(elapsed))}</p>}
    {values && <>
      <p className="source-hint">{values.length >= GROUP_LIMIT ? t('按行数降序，仅显示前 {0} 个值。', GROUP_LIMIT) : t('共 {0} 个值，按行数降序。', values.length)}
        {' '}{t('勾选或点击行选择，Shift 连选，拖动框选（按住 Ctrl 追加）。')} · {duration}</p>
      <div ref={list} className="group-values" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        <table className="reports-table group-table">
          <thead><tr>
            <th className="group-check"><input type="checkbox" aria-label={t('全选本页')} disabled={saving || !pageIndexes.length}
              checked={pageTicked === pageIndexes.length && pageTicked > 0}
              ref={input => { if (input) input.indeterminate = pageTicked > 0 && pageTicked < pageIndexes.length; }}
              onChange={event => setSelected(current => {
                const next = new Set(current);
                for (const index of pageIndexes) { if (event.target.checked) next.add(index); else next.delete(index); }
                return next;
              })} /></th>
            <th>{target.name}</th><th className="group-count">{t('数量')}</th>
          </tr></thead>
          <tbody>
            <TableState columns={3} loading={false} empty={!values.length} />
            {values.slice(page * 10, page * 10 + 10).map((item, offset) => {
              const index = page * 10 + offset;
              const ruleKinds = kinds.get(ruleValue(item));
              return <tr key={index} data-index={index} aria-selected={selected.has(index)} onClick={event => pick(index, event.shiftKey)}>
                <td className="group-check"><input type="checkbox" checked={selected.has(index)} aria-label={ruleValue(item)} onChange={() => {}} /></td>
                <td title={ruleValue(item)} data-copy={ruleValue(item)}>
                  <span className={item.value === null ? 'inherited' : ''}>{item.value === '' ? <span className="inherited">{t('（空字符串）')}</span> : ruleValue(item)}</span>
                  {ruleKinds?.has('valid') && <span className="tag tag-ok">{names.valid}</span>}
                  {ruleKinds?.has('invalid') && <span className="tag tag-warn">{names.invalid}</span>}
                </td>
                <td className="group-count">{number(item.count)}</td>
              </tr>;
            })}
            {/* Blank rows keep every page 10 rows tall, so the table and pager never move. */}
            {values.length > 0 && Array.from({ length: 10 - pageIndexes.length }, (_, offset) => <tr key={'blank' + offset} className="group-blank" aria-hidden="true"><td colSpan={3} /></tr>)}
          </tbody>
        </table>
        {box && <div className="group-marquee" style={box} />}
      </div>
      <Pagination page={page} total={values.length} onChange={setPage} />
      <div className="report-actions group-actions">
        <span className="source-hint">{t('已选 {0} 个值', selected.size)}</span>
        <button type="button" disabled={saving || !selected.size} onClick={() => setSelected(new Set())}>{t('清空选择')}</button>
        <button type="button" disabled={saving || !selected.size} onClick={() => void add('invalid')}>{t('添加到{0}', names.invalid)}</button>
        <button type="button" className="primary" disabled={saving || !selected.size} onClick={() => void add('valid')}>{t('添加到{0}', names.valid)}</button>
      </div>
    </>}
  </Modal>;
}

/** 注意事项 of a field: read-only, generated from its rules. */
function FieldNotesCell({ rules, notes }: { rules: Rule[]; notes?: string | null }) {
  const text = fieldNotes(rules, ruleNames(), notes);
  const line = text.replaceAll('\n', '；');
  return <td title={text} data-copy={line}>{line}</td>;
}

/**
 * Field rules in three kinds: 枚举值 (valid) and 过滤值 (invalid, excluded in the standard query) take pasted
 * values, one per line, saved as one rule each; 限定条件 (filter) is an SQL condition.
 */
function FieldRuleEditor({ target, rules, onChanged, onAdded }: { target: string; rules: Rule[]; onChanged: () => void; onAdded?: () => void }) {
  const [items, setItems] = useState(rules);
  const [kind, setKind] = useState<'valid' | 'invalid' | 'filter'>();
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const names = ruleNames();
  const kindName = (value: string) => names[value as keyof typeof names] ?? label(value);
  const values = kind === 'filter' ? [text.trim()].filter(Boolean) : ruleValues(text);
  const existing = new Set(items.filter(rule => rule.kind === kind).map(rule => (kind === 'filter' ? rule.condition : rule.value) ?? ''));
  const fresh = values.filter(value => !existing.has(value));
  const save = async () => {
    if (!kind || !fresh.length) return;
    setSaving(true);
    let added = 0;
    try {
      for (const value of fresh) {
        const rule = { target_key: target, kind, ...(kind === 'filter' ? { condition: value } : { value }) };
        const { id } = await post<{ id: number }>('/api/m/rule', rule, 'PUT');
        setItems(current => [...current, { ...rule, id }]);
        added++;
      }
      toast(t('已添加 {0} 条', added));
      setKind(undefined);
      setText('');
    } catch (error) { toast((error as Error).message); }
    finally { setSaving(false); if (added) { onChanged(); onAdded?.(); } }
  };
  const remove = async (id: number) => {
    setSaving(true);
    try { await del('/api/m/rule/' + id); setItems(current => current.filter(rule => rule.id !== id)); onChanged(); }
    catch (error) { toast((error as Error).message); }
    finally { setSaving(false); }
  };
  return <>
    <table className="reports-table rule-table">
      <thead><tr><th>{t('规则类型')}</th><th>{t('内容')}</th><th>{t('操作')}</th></tr></thead>
      <tbody>
        <TableState columns={3} loading={false} empty={!items.length} />
        {items.map(rule => { const content = rule.kind === 'filter' ? rule.condition : rule.value || rule.condition || rule.note;
          return <tr key={rule.id}><td>{kindName(rule.kind)}</td>
            <td title={content ?? ''}>{rule.kind === 'filter' ? <code>{content}</code> : content}</td>
            <td><button disabled={saving} className="report-delete" onClick={() => remove(rule.id)}>{t('删除')}</button></td></tr>; })}
      </tbody>
    </table>
    <div className="rule-add">
      <span>{t('添加')}：</span>
      <div className="segmented" role="group" aria-label={t('规则类型')}>
        {(['valid', 'invalid', 'filter'] as const).map(value => <button key={value} type="button" disabled={saving} aria-pressed={kind === value}
          onClick={() => { setKind(kind === value ? undefined : value); setText(''); }}>{names[value]}</button>)}
      </div>
    </div>
    {kind && <form className="rule-add-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      {kind === 'filter'
        ? <input autoFocus disabled={saving} value={text} placeholder={t('SQL 条件，如 is_test = 0')} aria-label={names.filter} onChange={event => setText(event.target.value)} />
        : <textarea autoFocus disabled={saving} rows={6} value={text} placeholder={t('每行一个值，可直接粘贴多行')} aria-label={names[kind]} onChange={event => setText(event.target.value)} />}
      <div className="report-actions">
        {kind !== 'filter' && <span className="source-hint">{values.length > fresh.length ? t('{0} 个值，其中 {1} 个已存在', values.length, values.length - fresh.length) : t('{0} 个值', values.length)}</span>}
        <button type="button" disabled={saving} onClick={() => { setKind(undefined); setText(''); }}>{t('取消')}</button>
        <button type="submit" className="primary" disabled={saving || !fresh.length}>{saving ? t('保存中…') : t('添加')}</button>
      </div>
    </form>}
  </>;
}

function RulesCell({ rules, onClick }: { rules?: Rule[]; onClick: () => void }) {
  const summary = rules?.map(rule => [label(rule.kind), rule.value || rule.condition || rule.note].filter(Boolean).join(' ')).join(' · ');
  return <td title={summary}><button className="report-name" onClick={onClick} aria-label={summary ? t('编辑规则') + ' · ' + summary : t('编辑规则')}>{summary || t('编辑规则')}</button></td>;
}

function CatalogRules({ target, onClose, onChanged }: { target: RuleTarget; onClose: () => void; onChanged: () => void }) {
  const detail = useApi<CatalogDetail>('/api/object?key=' + encodeURIComponent(target.objectKey));
  return <Modal wide title={target.name + ' · ' + t('规则')} onClose={onClose} actions={<button onClick={onClose}>{t('关闭')}</button>}>
    {detail.error && <p role="alert" className="source-error">{detail.error}</p>}
    {detail.loading && <p className="source-hint">{t('加载中…')}</p>}
    {detail.data && (target.objectKey === target.key
      ? <RuleEditor target={target.key} rules={detail.data.rules.filter(rule => rule.target_key === target.key)} kinds={['filter', 'note']} onChanged={onChanged} onAdded={() => recordUsage(target.objectKey)} />
      : <FieldRuleEditor target={target.key} rules={detail.data.rules.filter(rule => rule.target_key === target.key)} onChanged={onChanged} onAdded={() => recordUsage(target.objectKey)} />)}
  </Modal>;
}

/** `usageKey`: the object whose use count goes up when this cell is saved (table and field comments). */
function EditableCell({ rowKey, field, value, fallback, labelText, usageKey }: { rowKey: string; field: 'description' | 'meaning' | 'sample' | 'notes'; value?: string | null; fallback?: string | null; labelText: string; usageKey?: string }) {
  const objectComment = field === 'description';
  const [savedValue, setSavedValue] = useState<string | null>();
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const shift = useRef(false);
  const submit = useRef(() => {});
  const manual = savedValue === undefined ? value : savedValue;
  const display = manual ?? fallback ?? '';
  useEffect(() => {
    if (draft === undefined && restoreFocus.current) {
      restoreFocus.current = false;
      button.current?.focus();
    }
  }, [draft]);
  const close = () => { restoreFocus.current = true; setDraft(undefined); };
  const save = async (text: string) => {
    if (text === display) { close(); return; }
    setBusy(true);
    try {
      // A cleared comment stays empty instead of falling back to the database comment.
      const stored = text.trim() ? text : objectComment || field === 'meaning' ? '' : null;
      await post('/api/m/' + (objectComment ? 'object_biz' : 'column_biz'), { key: rowKey, [field]: stored }, 'PUT');
      setSavedValue(stored);
      close();
      toast(t('已保存'));
      if (usageKey) recordUsage(usageKey);
    } catch (error) { toast((error as Error).message); }
    finally { setBusy(false); }
  };
  const beginEdit = () => { if (draft === undefined) setDraft(display); };
  submit.current = () => { if (!busy && draft !== undefined) void save(draft); };
  const editing = draft !== undefined;
  useEffect(() => {
    const element = area.current;
    if (!element) return;
    // An Enter the IME does not use inserts a line break. This also covers IMEs such as Sogou whose Enter keydown reads as keyCode 229.
    const onLineBreak = (event: InputEvent) => {
      if (!['insertLineBreak', 'insertParagraph'].includes(event.inputType) || shift.current) return;
      event.preventDefault();
      submit.current();
    };
    element.addEventListener('beforeinput', onLineBreak);
    return () => element.removeEventListener('beforeinput', onLineBreak);
  }, [editing]);
  return <td className={objectComment ? 'catalog-edit catalog-object-comment' : 'catalog-edit'} title={display} data-copy={display}
    onDoubleClick={objectComment ? undefined : beginEdit}>
    {draft === undefined ? <button ref={button} className={manual == null && fallback ? 'inherited' : ''} aria-label={t('编辑{0}', labelText) + (display ? ' · ' + display : '')} onDoubleClick={objectComment ? beginEdit : undefined} onClick={event => { if (event.detail === 0) setDraft(display); }}>{display || '—'}</button>
      : <textarea ref={area} autoFocus rows={2} aria-label={labelText} value={draft} readOnly={busy} onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
        shift.current = event.shiftKey;
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' && !busy) { event.preventDefault(); setDraft(undefined); }
        if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit.current(); }
      }} />}
  </td>;
}

export function ChangeTable({ data, loading, error, showKey }: { data?: Page<any>; loading: boolean; error?: string; showKey?: boolean }) {
  const rows = data?.rows || [];
  const value = (field: string, text: string | null) => ['status', 'kind', 'nullable', 'layer'].includes(field) ? label(text) : text ?? '—';
  return <table className="reports-table change-table">
    <thead><tr><th>{t('时间')}</th>{showKey && <th>{t('对象 / 字段')}</th>}<th>{t('变更项')}</th><th>{t('修改前')}</th><th>{t('修改后')}</th><th>{t('来源')}</th></tr></thead>
    <tbody>
      <TableState columns={showKey ? 6 : 5} loading={loading} error={error} empty={!rows.length} />
      {rows.map(row => {
        const parts = row.key.split('.');
        const isObjectKey = parts.length >= 3 && !['system', 'rule', 'relation', 'flow_step', 'metric'].includes(row.entity);
        return <tr key={row.id}>
          <td>{utc(row.at)}</td>
          {showKey && <td title={row.key}>{isObjectKey ? <button className="report-name" onClick={() => openObject(parts.slice(0, 3).join('.'))}>{parts.slice(2).join('.')}</button> : row.key}</td>}
          <td>{label(row.entity)} · {label(row.field)}</td>
          <td title={row.before || ''}><span className="clip">{value(row.field, row.before)}</span></td>
          <td title={row.after || ''}><span className="clip">{value(row.field, row.after)}</span></td>
          <td>{label(row.source)}</td>
        </tr>;
      })}
    </tbody>
  </table>;
}
