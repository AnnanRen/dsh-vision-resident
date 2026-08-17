// dsh-vision-resident —— 客户端半（浏览器 bundle）
// 1. 输入框工具行左端（conversation.input.left）的小胶囊：
//    常驻显示视觉子代理状态（工作中/空闲）、模型名称、累计识别次数；点击打开详情页。
// 2. shell.overlay 全屏详情页：视觉子代理的完整对话史。
//    每条识别默认折叠：序号 + 图片缩略图 + 一句话概况；点击展开看
//    指令 / 思考过程 / 输出。头部有「← 主对话名」返回按钮；只有进入详情页
//    时才显示子代理名。
// 数据来源：轮询 Host 路由 /plugins/dsh-vision-resident/state；缩略图走
// /plugins/dsh-vision-resident/image?id=<attachmentId>。

window.__ModuleLoader__.load({
  id: 'dsh-vision-resident',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');
    const { useState, useEffect } = React;
    const h = React.createElement;

    const ENDPOINT = '/plugins/dsh-vision-resident/state';
    const IMG_ENDPOINT = '/plugins/dsh-vision-resident/image';
    const POLL_MS = 2000;

    // ---------- 共享状态存储（单轮询循环，小胶囊与详情页共用） ----------
    let snapshot = null;
    let sessionsList = null;
    let started = false;
    let fetching = false;
    let pollTimer = null;
    const snapListeners = new Set();

    const currentSessionId = () => {
      try { return sessionsList?.getSnapshot?.().current ?? undefined; } catch { return undefined; }
    };

    const tick = async (force) => {
      if (fetching) return;
      fetching = true;
      try {
        const sid = currentSessionId();
        const params = [];
        if (sid) params.push('session=' + encodeURIComponent(sid));
        if (force) params.push('refresh=1');
        const url = ENDPOINT + (params.length ? '?' + params.join('&') : '');
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          snapshot = { ...data, sessionId: sid };
          for (const fn of snapListeners) { try { fn(snapshot); } catch { /* ignore */ } }
        }
      } catch { /* 瞬时网络问题，保留上次快照 */ }
      finally { fetching = false; }
    };

    const startPolling = () => {
      if (started) return;
      started = true;
      tick(true);
      pollTimer = setInterval(() => tick(false), POLL_MS);
    };

    // ---------- 详情页开关（模块级，Pill 开 / Overlay 关） ----------
    let open = false;
    const openListeners = new Set();
    const setOpen = (v) => {
      open = v;
      for (const fn of openListeners) { try { fn(open); } catch { /* ignore */ } }
    };

    // ---------- Hooks ----------
    function useSnapshot() {
      const [state, setState] = useState(snapshot);
      useEffect(() => {
        const fn = (s) => setState(s);
        snapListeners.add(fn);
        if (snapshot) setState(snapshot);
        return () => snapListeners.delete(fn);
      }, []);
      return state;
    }
    function useOpenState() {
      const [state, setState] = useState(open);
      useEffect(() => {
        const fn = (v) => setState(v);
        openListeners.add(fn);
        return () => openListeners.delete(fn);
      }, []);
      return [state, setOpen];
    }

    // 会话感知快照：只信任属于当前会话的数据；切换对话瞬间不显示上一对话的信息
    function useSessionSnapshot() {
      const snap = useSnapshot();
      const sid = currentSessionId();
      const matched = snap && snap.sessionId && snap.sessionId === sid ? snap : null;
      useEffect(() => {
        if (!matched) tick(true);
      }, [matched]);
      return { snap: matched, sid };
    }

    // ---------- 工具 ----------
    function pad2(n) { return String(n).padStart(2, '0'); }
    function fmtTime(iso) {
      if (!iso) return '--:--:--';
      try {
        const d = new Date(iso);
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
      } catch { return '--:--:--'; }
    }
    function fmtDuration(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
      if (ms < 1000) return ms + 'ms';
      return (ms / 1000).toFixed(1) + 's';
    }
    function displayModel(id) {
      const m = String(id || '');
      const base = m.includes('/') ? m.slice(m.indexOf('/') + 1) : m;
      if (/^minimax/i.test(base)) return 'MiniMax-' + base.replace(/^minimax[-_.]?/i, '').toUpperCase();
      if (/^glm/i.test(base)) return 'GLM-' + base.replace(/^glm[-_.]?/i, '').toUpperCase();
      return base;
    }
    function sourceLabel(source) {
      if (source === 'auto') return '自动转译';
      if (source === 'tool') return '工具调用';
      return '其他';
    }

    // ---------- 样式 ----------
    const CSS = `
.dvr-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-interactive-border,#26282D);background:transparent;color:var(--dsw-alias-label-secondary,#9CA3AF);font-family:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;user-select:none;transition:background .15s,border-color .15s,color .15s;margin:0 2px}
.dvr-pill:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06));color:var(--dsw-alias-label-primary,#E5E7EB);border-color:var(--dsw-alias-interactive-border-hover,#3A3D44)}
.dvr-pill:active{transform:translateY(0.5px)}
.dvr-dot{width:7px;height:7px;border-radius:50%;flex:none;background:#6B7280}
.dvr-dot[data-status="working"]{background:#22C55E;animation:dvr-pulse 1.2s ease-in-out infinite}
.dvr-dot[data-status="error"]{background:#F59E0B}
@keyframes dvr-pulse{0%,100%{opacity:1;box-shadow:0 0 0 0 rgba(34,197,94,.45)}50%{opacity:.55;box-shadow:0 0 0 4px rgba(34,197,94,0)}}
.dvr-pill-model{font-weight:500;color:var(--dsw-alias-label-primary,#E5E7EB)}
.dvr-pill-count{font-variant-numeric:tabular-nums;opacity:.85}
.dvr-backdrop{position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;animation:dvr-fade .18s ease}
@keyframes dvr-fade{from{opacity:0}}
.dvr-panel{background:#0B0C0E;border:1px solid #1F2937;border-radius:16px;width:min(980px,94vw);height:min(88vh,820px);display:flex;flex-direction:column;overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,.5);animation:dvr-pop .2s var(--ds-ease-in-out,cubic-bezier(.4,0,.2,1))}
@keyframes dvr-pop{from{opacity:0;transform:translateY(10px) scale(.985)}}
.dvr-head{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid #1F2937;flex:none;min-width:0}
.dvr-back{display:inline-flex;align-items:center;gap:4px;background:none;border:none;color:#8A8E96;font-family:inherit;font-size:13px;cursor:pointer;padding:4px 8px;border-radius:8px;white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis}
.dvr-back:hover{background:rgba(255,255,255,.06);color:#E5E7EB}
.dvr-title{font-size:14px;font-weight:600;color:#fff;white-space:nowrap}
.dvr-title-sep{color:#3A3D44;flex:none}
.dvr-chip{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:#9CA3AF;background:#131313;border:1px solid #1F2937;border-radius:999px;padding:2px 9px;white-space:nowrap}
.dvr-chip[data-on="1"]{color:#86EFAC;border-color:rgba(34,197,94,.35);background:rgba(34,197,94,.08)}
.dvr-head-right{margin-left:auto;display:flex;align-items:center;gap:8px}
.dvr-close{background:none;border:none;color:#8A8E96;font-size:18px;line-height:1;width:30px;height:30px;border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:center}
.dvr-close:hover{background:rgba(255,255,255,.08);color:#fff}
.dvr-body{flex:1;overflow-y:auto;padding:14px 18px 20px;scrollbar-width:thin}
.dvr-empty{padding:60px 20px;text-align:center;color:#6B7280;font-size:13px;line-height:1.7;white-space:pre-line}
.dvr-live{display:flex;align-items:center;gap:10px;background:rgba(34,197,94,.06);border:1px solid rgba(34,197,94,.25);border-radius:10px;padding:10px 14px;margin-bottom:10px;color:#86EFAC;font-size:13px}
.dvr-live-dot{width:8px;height:8px;border-radius:50%;background:#22C55E;animation:dvr-pulse 1.2s ease-in-out infinite;flex:none}
.dvr-entry{border:1px solid #1F2937;border-radius:12px;margin-bottom:10px;overflow:hidden;background:#101114}
.dvr-entry[data-err="1"]{border-color:rgba(245,158,11,.4)}
.dvr-summary{display:flex;align-items:center;gap:10px;padding:8px 12px;cursor:pointer;list-style:none;user-select:none}
.dvr-summary::-webkit-details-marker{display:none}
.dvr-seq{font-size:11px;color:#6B7280;font-variant-numeric:tabular-nums;flex:none;min-width:30px}
.dvr-thumb{width:38px;height:38px;border-radius:8px;object-fit:cover;flex:none;border:1px solid #2A2C31;background:#1A1C20;display:block}
.dvr-thumb-ph{width:38px;height:38px;border-radius:8px;flex:none;display:flex;align-items:center;justify-content:center;background:#1A1C20;border:1px solid #2A2C31;color:#4B5563;font-size:15px}
.dvr-summary-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.dvr-summary-title{font-size:12.5px;color:#D1D5DB;line-height:1.4;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.dvr-summary-meta{display:flex;align-items:center;gap:8px;font-size:10.5px;color:#6B7280;flex-wrap:wrap}
.dvr-badge{font-size:10px;padding:1px 7px;border-radius:999px;border:1px solid #2A2C31;color:#9CA3AF}
.dvr-badge[data-src="auto"]{color:#7DB4FF;border-color:rgba(59,130,246,.4);background:rgba(59,130,246,.08)}
.dvr-badge[data-src="tool"]{color:#86EFAC;border-color:rgba(34,197,94,.35);background:rgba(34,197,94,.08)}
.dvr-meta-ok{color:#22C55E}
.dvr-meta-err{color:#F59E0B;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dvr-chevron{flex:none;color:#4B5563;font-size:11px;transition:transform .15s}
.dvr-entry[open] .dvr-chevron{transform:rotate(90deg)}
.dvr-detail{padding:0 12px 10px;border-top:1px solid #1A1C20}
.dvr-sec{padding:9px 0 2px}
.dvr-sec-label{font-size:10px;color:#6B7280;letter-spacing:.04em;margin-bottom:5px;font-weight:600}
.dvr-sec-text{font-size:12.5px;color:#D1D5DB;line-height:1.65;white-space:pre-wrap;word-break:break-word;margin:0 0 6px}
.dvr-sec-reason{font-size:12.5px;color:#9CA3AF;line-height:1.6;white-space:pre-wrap;word-break:break-word;font-style:italic;margin:0 0 6px}
.dvr-details{border:none;background:none;padding:0;width:100%;font-family:inherit}
.dvr-details summary{cursor:pointer;font-size:10px;color:#6B7280;letter-spacing:.04em;font-weight:600;padding:2px 0;user-select:none}
.dvr-details summary:hover{color:#9CA3AF}
`;

    // ---------- 组件 ----------
    function StatusDot({ status }) {
      return h('span', { className: 'dvr-dot', 'data-status': status === 'working' ? 'working' : (status === 'error' ? 'error' : 'idle') });
    }

    function Pill() {
      const { snap } = useSessionSnapshot();
      const [, setOpenState] = useOpenState();
      const working = !!snap && snap.status === 'working';
      const model = snap ? displayModel(snap.model || (snap.configured && snap.configured.model) || '') : '';
      const count = snap ? (snap.callCount || 0) : 0;
      const title = '视觉子代理' + (model ? ' · ' + model : '') + ' · 本对话 ' + count + ' 次识别，点击查看对话详情';
      return h('button', { className: 'dvr-pill', onClick: () => { tick(true); setOpenState(true); }, title },
        h(StatusDot, { status: working ? 'working' : (snap && snap.lastError ? 'error' : 'idle') }),
        h('span', { className: 'dvr-pill-model' }, model || '视觉'),
        h('span', { className: 'dvr-pill-count' }, '×' + count),
      );
    }

    function Thumb({ attachment }) {
      if (!attachment || !attachment.attachmentId) {
        return h('div', { className: 'dvr-thumb-ph' }, '🖼');
      }
      return h('img', {
        className: 'dvr-thumb',
        src: IMG_ENDPOINT + '?id=' + encodeURIComponent(attachment.attachmentId),
        loading: 'lazy',
        alt: '',
        onError: (e) => { e.currentTarget.style.display = 'none'; },
      });
    }

    function EntryCard({ entry }) {
      const reason = entry.reasoning || '';
      const detail = h('div', { className: 'dvr-detail' },
        h('div', { className: 'dvr-sec' },
          h('div', { className: 'dvr-sec-label' }, '指令'),
          h('pre', { className: 'dvr-sec-text' }, entry.prompt || '(无)'),
        ),
        reason
          ? h('details', { className: 'dvr-details' },
              h('summary', null, '思考过程'),
              h('pre', { className: 'dvr-sec-reason' }, reason),
            )
          : null,
        entry.ok
          ? h('div', { className: 'dvr-sec' },
              h('div', { className: 'dvr-sec-label' }, '识别结果'),
              h('pre', { className: 'dvr-sec-text' }, entry.output || '(空)'),
            )
          : h('div', { className: 'dvr-sec' },
              h('div', { className: 'dvr-sec-label' }, '失败'),
              h('pre', { className: 'dvr-sec-text', style: { color: '#F59E0B' } }, entry.error || '未知错误'),
            ),
      );
      const summary = h('summary', { className: 'dvr-summary' },
        h('span', { className: 'dvr-seq' }, '#' + entry.id),
        h(Thumb, { attachment: entry.attachment || null }),
        h('div', { className: 'dvr-summary-text' },
          h('div', { className: 'dvr-summary-title' }, entry.summary || entry.output || '(无概况)'),
          h('div', { className: 'dvr-summary-meta' },
            h('span', null, fmtTime(entry.at)),
            h('span', { className: 'dvr-badge', 'data-src': entry.source || 'other' }, sourceLabel(entry.source)),
            h('span', null, displayModel(entry.model)),
            h('span', null, fmtDuration(entry.durationMs)),
            entry.ok
              ? h('span', { className: 'dvr-meta-ok' }, '✓')
              : h('span', { className: 'dvr-meta-err', title: entry.error || '' }, '✗'),
          ),
        ),
        h('span', { className: 'dvr-chevron' }, '›'),
      );
      return h('details', { className: 'dvr-entry', 'data-err': entry.ok ? undefined : '1' }, summary, detail);
    }

    function OverlayRoot() {
      const [isOpen, setOpenState] = useOpenState();
      const { snap } = useSessionSnapshot();
      useEffect(() => {
        if (!isOpen) return undefined;
        tick(true);
        const onKey = (e) => { if (e.key === 'Escape') setOpenState(false); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [isOpen, setOpenState]);
      if (!isOpen) return null;

      const working = !!snap && snap.status === 'working';
      const model = snap ? displayModel(snap.model || (snap.configured && snap.configured.model) || '') : '';
      const count = snap ? (snap.callCount || 0) : 0;
      const entries = (snap && snap.messages) || [];
      const mainTitle = (snap && snap.mainTitle) || null;

      const cards = entries.slice().reverse().map((entry) => h(EntryCard, { key: entry.id, entry }));
      const body = h('div', { className: 'dvr-body' },
        working
          ? h('div', { className: 'dvr-live' },
              h('span', { className: 'dvr-live-dot' }),
              h('span', null, '正在识别…' + (model ? '（' + model + '）' : '')),
            )
          : null,
        cards.length === 0 && !working
          ? h('div', { className: 'dvr-empty' },
              '视觉子代理还没有对话记录。\n粘贴图片、或让主模型调用 describe_image / subagent_vision 后，\n这里会以对话形式展示它的每一次识别（折叠条目：序号 + 图片 + 概况，展开看详情）。',
            )
          : cards,
      );

      const head = h('div', { className: 'dvr-head' },
        h('button', { className: 'dvr-back', onClick: () => setOpenState(false), title: '返回主对话' },
          h('span', null, '←'),
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, mainTitle || '返回主对话'),
        ),
        h('span', { className: 'dvr-title-sep' }, '|'),
        h('span', { className: 'dvr-title' }, '视觉子代理'),
        h('span', { className: 'dvr-chip', 'data-on': working ? '1' : undefined },
          h(StatusDot, { status: working ? 'working' : 'idle' }),
          h('span', null, working ? '工作中' : '空闲'),
        ),
        h('span', { className: 'dvr-chip' }, h('span', null, model || '—')),
        h('span', { className: 'dvr-chip' }, '本对话 ' + count + ' 次'),
        h('div', { className: 'dvr-head-right' },
          h('button', { className: 'dvr-close', onClick: () => setOpenState(false), title: '关闭（Esc）' }, '✕'),
        ),
      );

      return h('div', { className: 'dvr-backdrop', onClick: (e) => { if (e.target === e.currentTarget) setOpenState(false); } },
        h('div', { className: 'dvr-panel', onClick: (e) => e.stopPropagation() }, head, body),
      );
    }

    // ---------- 挂载 ----------
    exports.inject = ['slots', 'sessions'];
    exports.apply = (ctx) => {
      sessionsList = ctx.sessions?.list ?? null;
      const style = document.createElement('style');
      style.id = 'dvr-css';
      style.textContent = CSS;
      document.head.appendChild(style);

      const slots = ctx.get('slots');
      if (slots === undefined) return;
      // 输入框工具行左端：常驻小胶囊（状态 / 模型 / 累计次数）
      try {
        slots.inject('conversation.input.left', () => slots.register(
          { name: 'conversation.input.left', id: 'dsh-vision-resident', order: 20 },
          Pill,
        ));
      } catch (error) {
        console.error('[dsh-vision-resident] input.left slot unavailable:', error);
      }
      // 全屏详情页：视觉子代理对话史
      try {
        slots.inject('shell.overlay', () => slots.register(
          { name: 'shell.overlay', id: 'dsh-vision-resident', order: 90 },
          OverlayRoot,
        ));
      } catch (error) {
        console.error('[dsh-vision-resident] overlay slot unavailable:', error);
      }
      startPolling();
    };

    return module.exports;
  }
});
