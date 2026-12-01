# MyMeta project rules

- 与用户的所有沟通（回复、提问、选项、总结）一律使用简体中文。

- Read `开发文档.md` (architecture, decisions, milestones) and `开发日志.md` (status, pitfalls) before changing anything; update the log after each milestone.
- UI follows MyBI `docs/ui-guidelines.md`: reuse its tokens and patterns (see `web/src/styles.css`); compact buttons; lists paginate 10 rows; toasts last 3 seconds.
- All interface text goes through `t()` with Simplified Chinese as source text and English in `web/src/locales/en.json`. Do not translate user data, object or column names.
- No interface text anywhere (pages, dialogs, toasts) may be selected by mouse drag or Ctrl+A, unless selecting is the feature's design. Drag selection is off globally in `web/src/styles.css` (`body, dialog`), Ctrl+A in `web/src/main.tsx`; both still work in input fields, and `.selectable` opts an element in. Content users need to take out gets a 复制 button instead.
- Times are stored and shown in UTC and labelled UTC.
- Sync only writes technical tables (`object_tech`, `column_tech`, `sync_run`, `change_log`, `todo`); manual business content lives in separate tables and is never overwritten by sync.
- New UI is previewed with `?mock` sample data (`web/src/mock.ts`) before real business logic.
- After every change, build the current code, force-restart the MyMeta service on its configured port, and verify that the replacement process responds.
- Work directly on main; only commit or push when asked.
