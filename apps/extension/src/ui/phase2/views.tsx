import type { ReactNode } from 'react';
import { Check, Favicon, Icon, plural } from '../kit';

// Phase 2 views, kept free of the store: each draws what it is given. The live containers
// (Workspace, ReorganizeModal, Overlays, Integrations) pass state from `useUi` and their RPCs.

export function SuggestNameChip({ state, reason, showTip, onClick }: { state: 'idle' | 'busy' | 'disabled'; reason?: string | null; showTip?: boolean; onClick?: () => void }) {
  if (state === 'busy') return <button className="pill busy hide-sm" aria-busy="true" disabled><span className="spin" />Suggesting…</button>;
  const pill = <button className="pill hide-sm" disabled={state === 'disabled'} aria-describedby={state === 'disabled' ? 'sugg-tip' : undefined} title={state === 'disabled' ? reason ?? undefined : 'Suggest a name from this space’s tabs'} onClick={onClick}><Icon name="sparkles" sm />Suggest name</button>;
  if (state !== 'disabled') return pill;
  return <span className="tipwrap">{pill}{showTip && reason && <span className="tip" id="sugg-tip" role="tooltip">{reason}</span>}</span>;
}

export type KindSource = 'default' | 'user' | 'ai';
export interface KindInfo {
  kind: 'work' | 'knowledge';
  source: KindSource;
  /** Who classified it, for example "Apple Intelligence". */
  classifiedBy?: string;
  confidence?: number;
  rationale?: string;
  /** Why the AI skipped this space, for example "only 1 tab". */
  skippedReason?: string;
  koshaSyncedAt?: number | null;
  /** `off`: Kosha is not set up. `paused`: set up, but this Space is not being mirrored. */
  koshaState?: 'off' | 'paused' | 'synced' | 'syncing' | 'failed';
}

/** The body of the Space type popover: the two types, then what the AI decided and the Kosha mirror. */
export function KindPopoverBody({ info, ago, onPick, onSyncNow }: { info: KindInfo; ago?: string; onPick?: (k: 'work' | 'knowledge') => void; onSyncNow?: () => void }) {
  return (
    <>
      <h4>Space type</h4>
      <button className={`opt ${info.kind === 'work' ? 'on' : ''}`} style={{ width: '100%', textAlign: 'left' }} onClick={() => onPick?.('work')}><Icon name="briefcase" /><div><b>Work</b><span>An active task or project. Its tabs stay in Tabla.</span></div></button>
      <button className={`opt ${info.kind === 'knowledge' ? 'on' : ''}`} style={{ width: '100%', textAlign: 'left' }} onClick={() => onPick?.('knowledge')}><Icon name="library" /><div><b>Knowledge</b><span>Reference and reading. Mirrors to Kosha.</span></div></button>
      {info.source === 'ai' && (
        <div className="aiwhy">
          <span className="by"><Icon name="sparkles" sm />Classified by {info.classifiedBy}</span>
          {info.rationale && <p title={info.rationale}>{info.rationale}</p>}
          {info.confidence !== undefined && <span className="conf num">{Math.round(info.confidence * 100)}% sure · picking a type yourself keeps it</span>}
        </div>
      )}
      {info.skippedReason && <div className="aiwhy"><span className="by" style={{ color: 'var(--text-muted)' }}><Icon name="info" sm />Not classified ({info.skippedReason})</span></div>}
      {info.kind === 'knowledge' && (
        <div className="ksync">
          {info.koshaState === 'failed' ? <><Icon name="alert" sm /><span style={{ color: 'var(--status-danger)' }}>Kosha sync failed</span></>
            : info.koshaState === 'syncing' ? <><span className="spin" />Syncing to Kosha…</>
            : info.koshaState === 'synced' ? <><Icon name="check" sm />Synced to Kosha · {ago}</>
            : info.koshaState === 'paused' ? <><Icon name="library" sm />Not mirrored to Kosha</>
            : <><Icon name="library" sm />Kosha is not set up</>}
          <span className="sp" />
          {info.koshaState !== 'off' && <button className="btn sm" disabled={info.koshaState === 'syncing'} onClick={onSyncNow}>{info.koshaState === 'failed' ? 'Retry' : info.koshaState === 'paused' ? 'Mirror to Kosha' : 'Sync now'}</button>}
        </div>
      )}
      {info.kind === 'work' && info.source === 'user' && <div className="foot">Set by you, so automatic typing leaves this space alone.</div>}
    </>
  );
}

export interface ProposedMove { id: string; title: string; url: string; rationale: string }
export interface MoveGroup { spaceId: string; title: string; color: string; moves: ProposedMove[] }
export type ReorganizeStatus = 'loading' | 'ready' | 'empty' | 'stale' | 'applying' | 'error';

const SkeletonRows = () => <>{[72, 54, 64, 48, 60].map((w, i) => <div key={i} className="skrow"><span className="skel" /><span className="skel" style={{ width: 16, height: 16, borderRadius: 4, flex: 'none' }} /><span className="skel" style={{ width: `${w}%` }} /></div>)}</>;

function ReorganizeBody({ status, error, groups, onRetry, children }: { status: ReorganizeStatus; error?: string; groups: MoveGroup[]; onRetry?: () => void; children: (groups: MoveGroup[]) => ReactNode }) {
  if (status === 'loading') return <div aria-busy="true" aria-label="Finding tabs that belong elsewhere"><SkeletonRows /></div>;
  if (status === 'empty') return <div className="rm-empty"><Icon name="check" /><strong>Everything looks well-organized</strong><span>No tab here fits another space better.</span></div>;
  if (status === 'error') return <div className="rm-empty"><Icon name="alert" /><strong>Suggestions did not load</strong><span>{error}</span><button className="btn" style={{ marginTop: 8 }} onClick={onRetry}><Icon name="refresh" sm />Try again</button></div>;
  return <>{children(groups)}</>;
}

/** The reorganize preview: a modal, moves grouped by the Space they go to, one checkbox each. */
export function ReorganizeModalView({ spaceTitle, provider, status, groups, checked, error, onToggle, onToggleGroup, onApply, onRefresh, onClose }: {
  spaceTitle: string; provider: string; status: ReorganizeStatus; groups: MoveGroup[]; checked: Set<string>; error?: string;
  onToggle?: (id: string) => void; onToggleGroup?: (spaceId: string) => void; onApply?: () => void; onRefresh?: () => void; onClose?: () => void;
}) {
  const total = groups.reduce((n, g) => n + g.moves.length, 0);
  const n = groups.reduce((c, g) => c + g.moves.filter((m) => checked.has(m.id)).length, 0);
  const into = groups.filter((g) => g.moves.some((m) => checked.has(m.id))).length;
  const canApply = (status === 'ready') && n > 0;
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="rmodal" role="dialog" aria-modal="true" aria-label={`Reorganize ${spaceTitle}`}>
        <div className="rm-h">
          <div className="tx">
            <h2 title={spaceTitle}>Reorganize “{spaceTitle}”</h2>
            <span className="by"><Icon name="sparkles" sm />{status === 'loading' ? `Asking ${provider}…` : `Suggested by ${provider} · moves into spaces you already have`}</span>
          </div>
          <button className="ib" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
        </div>
        {status === 'stale' && (
          <div className="bn warn rm-bn" role="status"><Icon name="alert" /><div className="tx"><strong>Your tabs changed</strong><span>These suggestions were made before that. Refresh to check them again.</span></div><button className="btn sm" onClick={onRefresh}><Icon name="refresh" sm />Refresh suggestions</button></div>
        )}
        <div className="rm-body" role="group" aria-label="Proposed moves">
          <ReorganizeBody status={status} error={error} groups={groups} onRetry={onRefresh}>
            {(gs) => gs.map((g) => (
              <section key={g.spaceId} className="rg" aria-label={`Move to ${g.title}`}>
                <div className="rg-h">
                  <Check on={g.moves.every((m) => checked.has(m.id))} onChange={() => onToggleGroup?.(g.spaceId)} label={`Move all ${plural(g.moves.length, 'tab')} to ${g.title}`} />
                  <span className="to">Move to</span><span className={`dot c-${g.color}`} /><b title={g.title}>{g.title}</b><span className="n num">{plural(g.moves.length, 'tab')}</span>
                </div>
                {g.moves.map((m) => {
                  const on = checked.has(m.id);
                  return (
                    <div key={m.id} className={`mv ${on ? '' : 'off'}`} onClick={() => onToggle?.(m.id)}>
                      <Check on={on} onChange={() => onToggle?.(m.id)} label={`Move ${m.title}`} />
                      <Favicon url={m.url} />
                      <div className="tx"><b title={m.title}>{m.title}</b><span title={m.rationale}>{m.rationale}</span></div>
                    </div>
                  );
                })}
              </section>
            ))}
          </ReorganizeBody>
        </div>
        <div className="rm-f">
          <span className="hint num"><Icon name="undo" sm />{status === 'ready' || status === 'stale' || status === 'applying' ? `${n} of ${total} selected · undo for 7 days` : 'Undo for 7 days'}</span>
          <span className="sp" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!canApply} onClick={onApply}>{status === 'applying' ? <><span className="spin" />Moving…</> : n === 0 && status === 'ready' ? 'Move 0 tabs' : status === 'ready' ? `Move ${plural(n, 'tab')}${into > 1 ? ` into ${into} spaces` : ''}` : 'Move tabs'}</button>
        </div>
      </div>
    </>
  );
}

/** Universal search footer badge while the Mac app adds matches by meaning. Hidden when it is offline. */
export function HybridBadge({ merging }: { merging?: boolean }) {
  return <span className="hyb" title="Keyword matches, plus matches by meaning from the Mac app">{merging ? <span className="spin" /> : <Icon name="sparkles" />}{merging ? 'Adding matches by meaning' : 'Hybrid'}</span>;
}

/* ---------- Settings: AI & Integrations (shared pieces; the live pane is in Integrations.tsx) ---------- */

export const ANTHROPIC_MODEL_LABELS: Record<string, string> = { 'claude-haiku-5-5': 'Claude Haiku 5.5 · fastest, about $0.0004 an action', 'claude-sonnet-5-5': 'Claude Sonnet 5.5 · stronger, about $0.007 an action' };

export function StatusPill({ tone, children }: { tone: 'ok' | 'err' | 'off' | 'busy' | 'warn'; children: ReactNode }) {
  return <span className={`statpill ${tone}`}>{tone === 'busy' ? <span className="spin" /> : <span className={`led ${tone === 'warn' ? 'warn' : ''}`} />}{children}</span>;
}

export const Cap = ({ on, children }: { on: boolean; children: ReactNode }) => <span className={`cap ${on ? '' : 'no'}`}><Icon name={on ? 'check' : 'x'} />{children}</span>;
