import { useState, useEffect, useCallback, useRef, lazy, Suspense } from "react";
import {
  fetchSessions,
  fetchSessionById,
  fetchTurns,
  fetchTurnByTrace,
  deleteSession,
  clearSessionTurns,
  deleteTurn,
  labelTurnSpeaker,
  replayTurn,
  testSessionInput,
  forceNewSession,
  rawRecordStart,
  rawRecordStop,
  rawRecordStatus,
  updateDeviceName,
  fetchRoster,
  type RosterMember,
  fetchExtractedTraces,
  fetchStreamStatus,
  type StreamStatusData,
  type Session,
  type Turn,
  type TraceResult,
  type IdentityDebug,
  type ReplayResult,
  type ReplayModeration,
  CONVERSATIONS_API_BASE,
  LIVE_CONVERSATIONS_API_BASE,
} from "./api";
import IdentityDebugDialog from "./IdentityDebugDialog";
import { useDebounce } from "./useDebounce";
import { TimeRangePicker, type TimeRange } from "./TimeRangePicker";
import { LatencyChart } from "./LatencyChart";
import { DeviceControl } from "./DeviceControl";
import { LogMonitor, type LogJumpFilter } from "./LogMonitor";
import { RosterDialog } from "./RosterDialog";
import { MemoryDialog } from "./MemoryDialog";
import { MemoryIngestDialog } from "./MemoryIngestDialog";
import { FaceRegisterDialog } from "./FaceRegisterDialog";
import { StreamControlDialog, deriveStreamState } from "./StreamControlDialog";
import { RawAudioDialog } from "./RawAudioDialog";
import { MemoryRecallPanel } from "./MemoryRecallPanel";
import { ConfigView } from "./ConfigView";
import { ApiTestView } from "./ApiTestView";
import { TrafficMonitor } from "./TrafficMonitor";
import { VideosView } from "./VideosView";
import { IdentityCallsView } from "./IdentityCallsView";
import "./App.css";

// 视觉识别模块体量大（含 vision.css 与全套面板组件），按需加载单独分包，
// 避免主包超过 500 kB
const VisionView = lazy(() =>
  import("./person_id/VisionView").then((m) => ({ default: m.VisionView })),
);

function formatTime(iso: string | null) {
  if (!iso) return "-";
  return new Date(iso).toLocaleString("zh-CN");
}

/** 一个会话的抽取归属（extracted_traces 接口的前端形态） */
interface SessionExtraction {
  /** 已进入过抽取批次的轮次 trace_id */
  traces: Set<string>;
  /** 其中抽取结果已被整设备清除的轮次 → 清除时刻 */
  erased: Record<string, string>;
  /** 会话最晚一次整设备清除的时刻；早于它且未抽取的轮次是清除时被丢弃的，不会再抽 */
  erasedAt: string | null;
}

function toSessionExtraction(d: { trace_ids: string[]; erased: Record<string, string> }): SessionExtraction {
  const stamps = Object.values(d.erased);
  return {
    traces: new Set(d.trace_ids),
    erased: d.erased,
    erasedAt: stamps.length ? stamps.reduce((a, b) => (a > b ? a : b)) : null,
  };
}

/** 轮次是否在整设备清除之前落库（两端都是产品时区的 naive 时间串，同一口径比较） */
function turnBeforeErase(turnCreatedAt: string | null, erasedAt: string | null): boolean {
  if (!turnCreatedAt || !erasedAt) return false;
  const a = new Date(turnCreatedAt).getTime(), b = new Date(erasedAt).getTime();
  return !isNaN(a) && !isNaN(b) && a < b;
}

/** 轮次打点（epoch 秒）。日志时间窗的结束取其中最晚的一个。 */
const TURN_STAMP_KEYS = [
  "t_vad_start", "t_vad_end", "t_asr_done", "t_query_ready",
  "t_voice_embed_start", "t_voice_embed_done",
  "t_image_fetch_start", "t_image_fetch_done",
  "t_agent_dispatch_start", "t_agent_start",
  "t_history_done", "t_identity_done",
  "t_vision_gate_start", "t_vision_gate_done",
  "t_names_done", "t_memory_done", "t_stateless_start",
  "t_intent_start", "t_intent_done",
  "t_subagent_start", "t_subagent_done",
  "t_emote_action_start", "t_emote_action_done",
  "t_llm_tool_start", "t_llm_tool_done",
  "t_tool_execute_start", "t_tool_execute_done",
  "t_llm_start", "t_llm_first_token", "t_first_token",
  "t_agent_done", "t_tts_first_audio", "t_tts_first_send",
] as const satisfies readonly (keyof Turn)[];

/** 这一轮在设备日志里的时间窗（epoch 毫秒）。
 *  created_at 是轮次开始。开始再提前 3s，把紧挨着的前置日志带上。
 *  结束至少覆盖开始后 45s；打点更晚则延伸到最晚打点后再留 20s。
 *  有 TTS 首包时按回复长度（约 4 字/秒）把播报尾巴算进去。
 *  整段不超过开始后 3 分钟。下一轮在本轮打点结束之后才开始时，结束收到下一轮起点，
 *  避免把后一轮整段卷进来；打断重叠（下一轮起点早于本轮最后打点）则不截。 */
function turnLogWindow(turn: Turn, nextCreatedAt?: string | null): { startMs: number; endMs: number } | null {
  if (!turn.created_at) return null;
  const startMs = new Date(turn.created_at).getTime();
  if (!Number.isFinite(startMs)) return null;

  let lastMs = startMs;
  for (const key of TURN_STAMP_KEYS) {
    const v = turn[key];
    if (typeof v === "number" && v > 1e9 && v < 1e11) {
      lastMs = Math.max(lastMs, v * 1000);
    }
  }

  let endMs = Math.max(startMs + 45_000, lastMs + 20_000);
  if (typeof turn.t_tts_first_send === "number" && turn.reply_text) {
    const speechMs = Math.min(turn.reply_text.length * 250, 180_000);
    endMs = Math.max(endMs, turn.t_tts_first_send * 1000 + speechMs);
  }
  endMs = Math.min(endMs, startMs + 180_000);
  if (nextCreatedAt) {
    const nextMs = new Date(nextCreatedAt).getTime();
    if (Number.isFinite(nextMs) && nextMs > lastMs && nextMs < endMs) {
      endMs = nextMs;
    }
  }
  return { startMs: startMs - 3_000, endMs };
}

/** epoch 毫秒 → datetime-local 本地时间（秒精度，日志页开始/结束框的值） */
function toDatetimeLocal(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 轮次卡片上的时间：点击进入该设备日志页，并按这一轮的时间范围过滤 */
function TurnTimeLink({ turn, deviceSn, nextCreatedAt, onOpen }: {
  turn: Turn;
  deviceSn: string;
  nextCreatedAt?: string | null;
  onOpen: (filter: LogJumpFilter) => void;
}) {
  const range = turnLogWindow(turn, nextCreatedAt);
  if (!range) return <span className="turn-time">{formatTime(turn.created_at)}</span>;
  return (
    <span
      className="turn-time turn-time-jump"
      data-tip="跳转到该设备的后端日志，按这一轮的时间范围过滤"
      onClick={(e) => {
        e.stopPropagation();
        onOpen({
          deviceSn,
          start: toDatetimeLocal(Math.floor(range.startMs / 1000) * 1000),
          end: toDatetimeLocal(Math.floor(range.endMs / 1000) * 1000 + 1000),
        });
      }}
    >
      {formatTime(turn.created_at)}
    </span>
  );
}

/* conversation_turns.kind：卡片徽标与详情面板共用文案 */
const TURN_KIND_TIPS: Record<string, string> = {
  chat: "对话轮：进 LLM 上下文，也参与记忆抽取",
  wake: "唤醒记录：只进控制台调试流，不进 LLM 上下文",
  noise: "拾音未识别：VAD 判有人声但 ASR 为空，语音留档可回放",
};

function TurnKindBadge({ kind }: { kind: string | null | undefined }) {
  if (!kind) return null;
  return (
    <span
      className={`badge kind kind-${kind}`}
      data-tip={TURN_KIND_TIPS[kind] ?? "轮次类别（conversation_turns.kind）"}
    >
      {kind}
    </span>
  );
}

type ConfirmState = {
  message: string;
  resolve: (ok: boolean) => void;
} | null;

/** speaker_id → 展示名，以及花名册成员列表（标记说话人时从这里选）。
 *  名字不落库（可改名），从当前会话设备所属家庭的花名册现查
 *  （多家庭同库，按 device_sn 取本家）；agent_server 不可达时降级为只显示裸 id。 */
function useSpeakerNames(deviceSn: string | null | undefined) {
  const [names, setNames] = useState<Record<string, string>>({});
  const [members, setMembers] = useState<RosterMember[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [deviceSeen, setDeviceSeen] = useState(deviceSn);
  const seq = useRef(0);
  /* 换设备立刻清掉上一户的成员，避免标记菜单短暂列出别人家的人 */
  if (deviceSn !== deviceSeen) {
    setDeviceSeen(deviceSn);
    setNames({});
    setMembers([]);
    setError(null);
  }
  const reload = useCallback(async () => {
    const ticket = ++seq.current;
    if (!deviceSn) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const roster = await fetchRoster(deviceSn);
      if (ticket !== seq.current) return;
      const map: Record<string, string> = {};
      for (const m of roster.members) {
        const n = m.name || m.aliases[0];
        if (n) map[m.person_id] = n;
      }
      setNames(map);
      setMembers(roster.members);
      setError(null);
    } catch (e: any) {
      if (ticket !== seq.current) return;
      /* 同一设备刷新失败时留着上次的名单；换设备时上面已经清空 */
      setError(e?.message || String(e));
    } finally {
      if (ticket === seq.current) setLoading(false);
    }
  }, [deviceSn]);
  useEffect(() => { reload(); }, [reload]);
  return {
    speakerNames: names,
    rosterMembers: members,
    rosterError: error,
    rosterLoading: loading,
    reloadSpeakerNames: reload,
  };
}

function rosterMemberTitle(m: RosterMember): string {
  return m.name || m.aliases[0] || m.person_id;
}

/** 没归到具体人、但画面里不止一个时，标签显示「多人」。
 *  对话轮看融合结论；主动招呼只有视觉，按画面人数判断。 */
function unattributedMulti(
  speakerId: string | null | undefined,
  debug: IdentityDebug | null | undefined,
): boolean {
  if (speakerId || !debug) return false;
  if (debug.fusion) return debug.fusion.recognition === "multi";
  return (debug.vision.target_num ?? 0) > 1;
}

/** query 行右侧的说话人标识：名称 (speaker_id)；没名字只显示裸 id。
 *  与 query 同行右对齐、不收缩——query 过长时自行换行，徽章位置和空间不受挤压。
 *  名称优先用轮次里的当时快照（speaker_name，便于追溯），老数据没快照时退化为按花名册现查。
 *  冲突/疑似轮加对应记号（该轮归属存疑）；轮次带 identity_debug 时标签可点击。
 *  有融合结论时弹窗展示视觉/声纹/融合；只有视觉快照时弹窗只展示视觉。 */
function SpeakerBadge({ speakerId, speakerName, kind, suspected, debug, names, onShowDebug }: {
  speakerId: string | null | undefined;
  speakerName: string | null | undefined;
  kind: string | null | undefined;       /* 落库的 speaker_conflict_kind（仲裁走向） */
  suspected: boolean | null | undefined;
  debug: IdentityDebug | null | undefined;
  names: Record<string, string>;
  onShowDebug: (payload: { debug: IdentityDebug; conflict: boolean; suspected: boolean }) => void;
}) {
  /* 没归到人但有识别记录时也要能点开：融合轮看为什么没认出，主动招呼看视觉结果 */
  if (!speakerId && !debug) return null;
  const name = speakerId ? (speakerName || names[speakerId]) : null;
  const multi = unattributedMulti(speakerId, debug);
  const text = speakerId ? (name ? `${name} (${speakerId})` : speakerId) : (multi ? "多人" : "未识别");
  /* 仲裁走向统一从 speaker_conflict_kind 取（历史形态——speaker_conflict 布尔
     旗标、字段名 kind、枚举值 mark——存量均已由 session_store 启动补丁订正,
     这里不留旧名分支）；该列早于列诞生的行退化读融合记录 */
  const effKind = kind ?? debug?.fusion?.conflict_kind ?? null;
  const source = debug?.fusion?.source ?? null;
  const isConflict = effKind === "voice_doubt";
  const marks: string[] = [];
  let markTip = "";
  if (isConflict) {
    marks.push("冲突");
    markTip = "看清了镜头里的人，但这句话的声音没听准——归他但存疑，这句不写进他的记忆";
  } else if (suspected) {
    if (effKind === "voice_override") {
      marks.push("疑似·声纹改判");
      markTip = "镜头里看到的是别人，这句话的声纹强指向此人，按疑似档归属给他";
    } else if (source === "voice") {
      marks.push("疑似·凭声音");
      markTip = "镜头里没认出人，凭这句话的声音像他归属";
    } else if (source === "vision") {
      marks.push("疑似·没看清");
      markTip = "没看清人（视觉置信只到疑似档），按最像的人归属";
    } else {
      marks.push("疑似");
      markTip = "归属存疑";
    }
  }
  const clickHint = !debug ? `speaker_id: ${speakerId}`
    : `speaker_id: ${speakerId ?? "无"}；点击查看${debug.fusion ? "本轮身份融合过程" : "本轮视觉识别"}`;
  const tip = [multi ? "画面里不止一个人，不能确定说话的是谁" : markTip, clickHint]
    .filter(Boolean).join("。");
  return (
    <span
      className={[
        "speaker-badge",
        multi ? "multi" : (name ? "" : "unnamed"),
        isConflict ? "conflict" : "",
        suspected ? "suspected" : "",
        debug ? "clickable" : "",
      ].join(" ").replace(/\s+/g, " ").trim()}
      data-tip={tip}
      onClick={debug ? (e) => {
        e.stopPropagation();  // 别触发轮次卡片的选中
        onShowDebug({ debug, conflict: isConflict, suspected: !!suspected });
      } : undefined}
    >
      {marks.length > 0 && <b className="speaker-mark">{marks.join("·")}</b>}
      {text}
    </span>
  );
}

/** 给一轮对话标「用户是谁」：从当前设备花名册选人，写入对话库。
 *  与左侧自动识别徽章独立——标完不改 speaker_id。 */
function TurnSpeakerLabel({
  turnId, personId, personName, names, members, rosterError, rosterLoading, onSaved,
}: {
  turnId: number;
  personId: string | null | undefined;
  personName: string | null | undefined;
  names: Record<string, string>;
  members: RosterMember[];
  rosterError: string | null;
  rosterLoading: boolean;
  onSaved: (turnId: number, personId: string | null, name: string | null) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    /* 菜单自己的滚动不能关；对话列表滚动会让 fixed 菜单位置错位，直接关掉 */
    const closeOnScroll = (e: Event) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("resize", closeOnScroll);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("resize", closeOnScroll);
    };
  }, [open]);

  const shown = personId ? (names[personId] || personName || personId) : null;
  const spaceBelow = anchor ? window.innerHeight - anchor.bottom : 0;
  const above = !!anchor && spaceBelow < 280 && anchor.top > spaceBelow;

  const choose = async (member: RosterMember | null) => {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    const nextId = member?.person_id ?? null;
    const nextName = member ? rosterMemberTitle(member) : null;
    try {
      const saved = await labelTurnSpeaker(turnId, { person_id: nextId, name: nextName });
      onSaved(turnId, saved.labeled_speaker_id, saved.labeled_speaker_name);
      setOpen(false);
    } catch (e: any) {
      setSaveError(e?.message || String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="speaker-label" ref={rootRef}>
      <button
        type="button"
        className={`speaker-label-btn ${shown ? "set" : ""}`}
        data-tip={shown
          ? `人工标记的说话人：${shown}${personId ? `（${personId}）` : ""}。点击更改`
          : "从花名册标记这轮对话的用户是谁"}
        onClick={(e) => {
          if (open) {
            setOpen(false);
            return;
          }
          setSaveError(null);
          setAnchor(e.currentTarget.getBoundingClientRect());
          setOpen(true);
        }}
      >
        {shown ? `标记 · ${shown}` : "标记"}
      </button>
      {open && anchor && (
        <div
          className={`speaker-label-menu ${above ? "above" : ""}`}
          style={{ top: above ? anchor.top - 4 : anchor.bottom + 4, left: anchor.right }}
        >
          <div className="speaker-label-menu-title">这轮用户是谁</div>
          {rosterLoading && members.length === 0 && (
            <div className="speaker-label-empty">花名册加载中…</div>
          )}
          {rosterError && members.length === 0 && (
            <div className="speaker-label-empty">{rosterError}</div>
          )}
          {!rosterLoading && !rosterError && members.length === 0 && (
            <div className="speaker-label-empty">花名册还没有成员</div>
          )}
          {members.map((m) => {
            const title = rosterMemberTitle(m);
            const selected = m.person_id === personId;
            return (
              <button
                type="button"
                key={m.person_id}
                className={`speaker-label-item ${selected ? "selected" : ""}`}
                disabled={saving}
                onClick={() => choose(m)}
              >
                <span className="speaker-label-item-name">{title}</span>
                {title !== m.person_id && (
                  <span className="speaker-label-item-id">{m.person_id}</span>
                )}
              </button>
            );
          })}
          {personId && (
            <button
              type="button"
              className="speaker-label-clear"
              disabled={saving}
              onClick={() => choose(null)}
            >
              清除标记
            </button>
          )}
          {saveError && <div className="speaker-label-empty">{saveError}</div>}
        </div>
      )}
    </div>
  );
}

/** 存量轮未落 prompt_memory / prompt_time：开「最新提示词」时只能空记忆 + 现生成时间 */
function replayLacksPromptParts(json: string): boolean {
  try {
    const p = JSON.parse(json) as { prompt_memory?: string | null; prompt_time?: string | null };
    return p.prompt_memory == null && p.prompt_time == null;
  } catch {
    return false;
  }
}

function ReplayModerationPanel({ moderation }: { moderation: ReplayModeration }) {
  const submitted = moderation.submitted;
  const final = moderation.final;
  const sourceLabel = final?.source === "rule" ? "正则规则" : final?.source === "llm" ? "风控模型" : final?.source;
  const originHint = submitted?.reply_origin === "replay"
    ? "【机器人回复】用本次 agent 复现的最新出文（模式切换，审「这次的输出会怎么判」）"
    : submitted?.reply_origin === "checked"
      ? "【机器人回复】用当时跨阈值送审的前缀（checked_text）"
      : submitted?.reply_origin === "original"
        ? "【机器人回复】用规则命中时的累计全文"
        : submitted?.reply_origin === "reply"
          ? "【机器人回复】用未拦截轮的完整落库回复"
          : submitted?.reply_origin === "original_fallback"
            ? "该轮拦截时未记录送审前缀，退回命中时刻全量原文（可能比当时送审更长）"
            : "送审文本与【最近对话】按该轮落库记录重建（不含本次 agent 新出文）";

  return (
    <section className="detail-section replay-moderation">
      <h4>🛡️ 风控复现</h4>
      <p className="replay-mod-hint">{originHint}</p>
      {submitted?.reply_origin === "original_fallback" && (
        <div className="replay-mod-warn">
          存量拦截轮没有 moderation_checked_text。original_text 是命中瞬间的全量累计，不是跨阈值送进模型的那份前缀。
        </div>
      )}
      {moderation.replay_reply_differs && (
        <div className="replay-mod-warn">
          {submitted?.reply_origin === "replay"
            ? "本次复现出文与当时送审文本不同；风控已按本次最新出文审核，结论与当时判定不可直接对比。"
            : "本次 agent 出文与当时送审文本不同；风控按下述当时上下文审核，未使用本次新出文。"}
        </div>
      )}
      {moderation.error && <div className="replay-error">❌ {moderation.error}</div>}
      {moderation.skipped && <div className="replay-mod-skip">⏭ {moderation.skipped}</div>}
      {submitted && (
        <details className="replay-mod-payload" open>
          <summary>
            {submitted.reply_origin === "replay" ? "送审上下文（最新出文）" : "当时送审上下文"}
            {submitted.history_turn_count > 0
              ? `（前 ${submitted.history_turn_count} 轮，窗口 ${submitted.context_turns}）`
              : "（无最近对话）"}
            {submitted.turn_moderated && (
              <span className="badge moderation">
                当时已拦截{submitted.turn_moderation_source === "rule" ? " · 规则" : submitted.turn_moderation_source === "llm" ? " · 模型" : ""}
              </span>
            )}
          </summary>
          {submitted.reply_origin === "replay" && submitted.recorded_reply_text
            && submitted.recorded_reply_text !== submitted.reply_text && (
            <div className="replay-mod-diff">
              <div><label>本次送审（最新出文）</label><pre>{submitted.reply_text || "(空)"}</pre></div>
              <div><label>当时落库的送审文本</label><pre>{submitted.recorded_reply_text}</pre></div>
            </div>
          )}
          {submitted.reply_origin !== "replay" && submitted.checked_text && submitted.original_text
            && submitted.checked_text !== submitted.original_text && (
            <div className="replay-mod-diff">
              <div><label>实际送审前缀</label><pre>{submitted.checked_text}</pre></div>
              <div><label>命中时刻全量原文</label><pre>{submitted.original_text}</pre></div>
            </div>
          )}
          <pre className="replay-mod-user-content">{submitted.user_content || "(空)"}</pre>
        </details>
      )}
      {final && (
        <>
          <div className="replay-mod-head">
            <span className={`replay-mod-badge ${final.risky ? "risky" : "ok"}`}>
              {final.risky ? `⛔ 有风险 · ${sourceLabel}` : "✔ 无风险"}
            </span>
            {moderation.enabled === false && (
              <span className="replay-mod-badge off">风控开关当前关闭（复现仍按开启审核）</span>
            )}
          </div>
          <div className="replay-mod-layers">
            {moderation.rule && (
              <span>
                规则层（{moderation.rule.rule_count} 条）:{" "}
                {moderation.rule.hit ? (
                  <>命中 <code>{moderation.rule.pattern}</code></>
                ) : (
                  "未命中"
                )}
              </span>
            )}
            {moderation.llm && (
              <span>
                模型层:{" "}
                {!moderation.llm.checked ? (
                  "未配置风控模型"
                ) : moderation.llm.error ? (
                  <>调用失败（生产按无风险放行）: {moderation.llm.error}</>
                ) : moderation.llm.risky ? (
                  "判定有风险"
                ) : (
                  "判定无风险"
                )}
                {moderation.llm.elapsed_ms != null && (
                  <span className="replay-mod-elapsed">
                    {" "}· 首token {moderation.llm.ttft_ms ?? "?"}ms / 总 {moderation.llm.elapsed_ms}ms
                  </span>
                )}
                {moderation.llm.model && <code>{moderation.llm.model}</code>}
              </span>
            )}
            {moderation.llm?.raw_output != null && (
              <span>
                模型输出: <code>{moderation.llm.raw_output}</code>
              </span>
            )}
          </div>
          {final.risky && final.replacement && (
            <div className="replay-mod-replacement">替代话术：{final.replacement}</div>
          )}
        </>
      )}
    </section>
  );
}

export default function App() {
  const [activeTab, setActiveTab] = useState<"conversations" | "deviceControl" | "logs" | "traffic" | "vision" | "videos" | "identityCalls" | "apiTest" | "config">("conversations");
  /* 对话分析页跳转到日志页时预填的精确过滤条件（一次性，LogMonitor 挂载后消费） */
  const [logJumpFilter, setLogJumpFilter] = useState<LogJumpFilter | null>(null);
  const openLogsWith = (filter: LogJumpFilter) => {
    setLogJumpFilter(filter);
    setActiveTab("logs");
  };
  /* 家庭花名册对话框：按会话设备打开（多家庭同库，只看该设备所属家庭） */
  const [rosterDeviceSn, setRosterDeviceSn] = useState<string | null>(null);
  /* 记忆查询对话框：同上按设备所属家庭（B 类 key 树 + A 类分页表） */
  const [memoryDeviceSn, setMemoryDeviceSn] = useState<string | null>(null);
  /* 抽取记录对话框：记忆抽取/应用运行日志（每次批处理一行，含触发原因与过程回放）。
     traceId 给定时是轮次行入口（只看该轮所在批次），否则是全家庭列表入口 */
  const [ingestDialog, setIngestDialog] = useState<
    { deviceSn: string; sessionId?: number; traceId?: string } | null>(null);
  /* 注册人脸对话框：输入人名后触发该设备的引导式人脸注册（结果以设备播报为准） */
  const [faceRegDeviceSn, setFaceRegDeviceSn] = useState<string | null>(null);
  /* 摄像头拉流控制对话框（查看拉流状态 / 开启 / 关闭） */
  const [streamDialogSn, setStreamDialogSn] = useState<string | null>(null);
  /* 当前会话设备的拉流状态（会话头部指示灯用；person_id 未启用时按钮不显示） */
  const [streamStatus, setStreamStatus] = useState<StreamStatusData | null>(null);
  /* 当前会话的抽取归属（轮次行「已抽取 / 结果已清除 / 已丢弃 / 未抽取」标记）。
     记忆系统未启用时为 null，轮次行不显示任何抽取标记 */
  const [extractedTraces, setExtractedTraces] = useState<SessionExtraction | null>(null);
  
  /* ── 从 URL 读取初始筛选条件 ── */
  const initParams = new URLSearchParams(window.location.search);

  const [initSessionId] = useState(() => new URLSearchParams(window.location.search).get("sessionId"));
  const [initTurnId] = useState(() => new URLSearchParams(window.location.search).get("turnId"));

  /* ── Filter state ── */
  const [filterSn, setFilterSn] = useState(initParams.get("sn") ?? "");
  const [filterUser, setFilterUser] = useState(initParams.get("user") ?? "");
  const [filterTrace, setFilterTrace] = useState(initParams.get("trace") ?? "");
  const [timeRange, setTimeRange] = useState<TimeRange>({
    start: initParams.get("start") ?? "",
    end: initParams.get("end") ?? "",
  });
  const [filterOnline, setFilterOnline] = useState(() => {
    return localStorage.getItem("filterOnline") === "true";
  });

  const debouncedSn = useDebounce(filterSn);
  const debouncedUser = useDebounce(filterUser);

  /* ── Sessions state ── */
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsHasMore, setSessionsHasMore] = useState(false);
  const [sessionsCursor, setSessionsCursor] = useState<number | null>(null);

  /* ── Turns state ── */
  const [selectedSession, setSelectedSession] = useState<Session | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [turnsLoading, setTurnsLoading] = useState(false);
  const [turnsHasMore, setTurnsHasMore] = useState(false);
  const [turnsCursor, setTurnsCursor] = useState<number | null>(null);
  const [selectedTurn, setSelectedTurn] = useState<Turn | null>(null);
  /* 身份融合调试弹窗（点轮次卡片的说话人标签打开） */
  const [identityDebugShown, setIdentityDebugShown] = useState<{
    debug: IdentityDebug; conflict: boolean; suspected: boolean;
  } | null>(null);

  /* ── Test Input State ── */
  const [testInputText, setTestInputText] = useState("");
  const [testInputWithTts, setTestInputWithTts] = useState(() => {
    const saved = localStorage.getItem("testInputWithTts");
    return saved ? saved === "true" : true;
  });
  const [testInputLoading, setTestInputLoading] = useState(false);

  /* ── 原始音频录制（VAD 调试）── 开关作用在持有设备连接的 voice 实例上，
     切会话时查一次真实状态回填按钮；列表对话框展示已落 COS 的分段 */
  const [rawRecording, setRawRecording] = useState(false);
  const [rawRecLoading, setRawRecLoading] = useState(false);
  const [rawAudioDialog, setRawAudioDialog] = useState<
    { sessionId: number; deviceSn: string } | null>(null);

  useEffect(() => {
    setRawRecording(false);
    if (!selectedSession?.is_online) return;
    let cancelled = false;
    rawRecordStatus(selectedSession.id, selectedSession.device_sn)
      .then((r) => { if (!cancelled) setRawRecording(r.recording); })
      .catch(() => { /* 设备刚离线等场景，按钮保持未录制态即可 */ });
    return () => { cancelled = true; };
  }, [selectedSession?.id, selectedSession?.is_online, selectedSession?.device_sn]);

  /* 原始音频对话框点 VAD 区间 → 选中对应对话记录。优先在已加载的轮次里找
     （命中即高亮并滚动到卡片）；翻页外的老轮次按 trace 现查进详情面板后，
     继续向更早翻页把它补进列表——否则列表里没有这张卡片，无法高亮/滚动，
     看起来就像"点了没跳过去" */
  const selectTurnByTrace = async (traceId: string) => {
    const loaded = turns.find((t) => t.trace_id === traceId);
    if (loaded) {
      setSelectedTurn(loaded);
      setTurnScrollNonce((n) => n + 1);
      return;
    }
    let result: TraceResult;
    try {
      result = await fetchTurnByTrace(traceId);
    } catch {
      alert("未找到该轮对话记录（可能已被删除）");
      return;
    }
    setSelectedTurn(result.turn);
    if (result.session.id === selectedSession?.id) {
      // 借 turnsLoading 禁用「加载更早」按钮，避免并发翻页重复前插
      setTurnsLoading(true);
      let cursor = turnsCursor;
      let hasMore = turnsHasMore;
      const older: Turn[] = [];
      try {
        while (hasMore && cursor != null) {
          const data = await fetchTurns(result.session.id, { cursor, page_size: 50 });
          // 每往前翻一页记录更早，反转成正序后整页插到累积结果的最前面
          older.unshift(...[...data.items].reverse());
          hasMore = data.has_more;
          cursor = data.next_cursor;
          if (data.items.some((t) => t.id === result.turn.id)) break;
        }
        if (older.length) {
          setTurns((prev) => [...older, ...prev]);
          setTurnsHasMore(hasMore);
          setTurnsCursor(cursor);
        }
      } catch {
        /* 翻页失败不影响详情面板展示，静默即可 */
      } finally {
        setTurnsLoading(false);
      }
    }
    setTurnScrollNonce((n) => n + 1);
  };

  const toggleRawRecording = async () => {
    if (!selectedSession) return;
    setRawRecLoading(true);
    try {
      const r = rawRecording
        ? await rawRecordStop(selectedSession.id, selectedSession.device_sn)
        : await rawRecordStart(selectedSession.id, selectedSession.device_sn);
      setRawRecording(r.recording);
    } catch (err: any) {
      alert(`录制操作失败: ${err.message || String(err)}`);
    } finally {
      setRawRecLoading(false);
    }
  };

  /* ── Live Stream State ── */
  const [liveStreamEnabled, setLiveStreamEnabled] = useState(() => {
    const saved = localStorage.getItem("liveStreamEnabled");
    return saved ? saved === "true" : false;
  });
  // 实时卡片列表：通常只有一张（当前轮）；打断场景下被打断轮的卡片以
  // finalizing=true 降级为"等待保存"留在原地，等它的 done 触发列表刷新后
  // 再移除——避免半截回复在落库完成前从页面上消失
  type LiveTurn = Partial<Turn> & { finalizing?: boolean };
  const [liveTurns, setLiveTurns] = useState<LiveTurn[]>([]);
  // 是否有正在流式输出的轮次（不含等待保存的），决定发送按钮的打断语义提示
  const liveStreaming = liveTurns.some(t => !t.finalizing);
  const turnListRef = useRef<HTMLDivElement>(null);
  const userScrolledUpRef = useRef(false);
  // done 事件的列表刷新串行链：打断场景下多个轮次的 done 会先后到达，
  // 各自的 fetchTurns 若并发，晚发出的请求先返回时会被早请求的旧快照
  // 覆盖（刚落库的轮次从列表里消失）。串行保证快照只变新不回退
  const doneRefreshChainRef = useRef<Promise<void>>(Promise.resolve());

  /* ── Trace lookup loading ── */
  const [traceLoading, setTraceLoading] = useState(false);
  /* 定位到某轮次（日志页/Trace 查询/VAD 区间跳转/分享链接恢复）后递增，
     驱动下方 effect 在 React 提交 DOM 后按 data-turn-id 滚到高亮卡片。
     不能在 setSelectedTurn 后直接 rAF 查 .turn-card.active：active 类
     要等重渲染 commit 才出现，rAF 可能抢先执行导致 querySelector 落空 */
  const [turnScrollNonce, setTurnScrollNonce] = useState(0);

  /* ── 说话人名字映射（按当前会话设备的家庭花名册现查） ── */
  const { speakerNames, rosterMembers, rosterError, rosterLoading, reloadSpeakerNames } =
    useSpeakerNames(selectedSession?.device_sn);

  const applySpeakerLabel = useCallback((
    turnId: number, personId: string | null, name: string | null,
  ) => {
    const patch = { labeled_speaker_id: personId, labeled_speaker_name: name };
    setTurns(prev => prev.map(t => t.id === turnId ? { ...t, ...patch } : t));
    setSelectedTurn(prev => prev && prev.id === turnId ? { ...prev, ...patch } : prev);
  }, []);

  /* ── Replay modal ── */
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayInput, setReplayInput] = useState('');
  // 被复现的原轮次快照: 复现结果甘特图以它为骨架逐行对齐（复现未执行的阶段画灰色占位）
  const [replayOriginTurn, setReplayOriginTurn] = useState<Turn | null>(null);
  /* 风控复现送审文本模式：false=当时落库的送审文本，true=本次复现最新出文；跨会话记住 */
  const [replayModUseLatest, setReplayModUseLatest] = useState(() => {
    return localStorage.getItem("replayModUseLatest") === "true";
  });
  /* 主对话提示词：false=落库 system_prompt，true=当前生效的 small_talk；跨会话记住 */
  const [replayUseLatestPrompt, setReplayUseLatestPrompt] = useState(() => {
    return localStorage.getItem("replayUseLatestPrompt") === "true";
  });
  /* 时间/日期块的时刻：false=还原当时对话的时刻（落库 prompt_time），true=用现在；跨会话记住 */
  const [replayUseLatestTime, setReplayUseLatestTime] = useState(() => {
    return localStorage.getItem("replayUseLatestTime") === "true";
  });
  const [replayRecomputeGate, setReplayRecomputeGate] = useState(() => {
    return localStorage.getItem("replayRecomputeGate") === "true";
  });
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayResult, setReplayResult] = useState<ReplayResult | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);

  /* ── Resize Detail Panel ── */
  const [detailWidth, setDetailWidth] = useState(() => {
    const saved = localStorage.getItem("detailWidth");
    return saved ? Math.max(parseInt(saved, 10), 380) : 380;
  });

  /* ── Custom confirm dialog ── */
  const [confirmState, setConfirmState] = useState<ConfirmState>(null);
  const showConfirm = useCallback((message: string): Promise<boolean> => {
    return new Promise((resolve) => {
      setConfirmState({ message, resolve });
    });
  }, []);
  const handleConfirmClose = (ok: boolean) => {
    if (confirmState) {
      confirmState.resolve(ok);
      setConfirmState(null);
    }
  };

  useEffect(() => {
    localStorage.setItem("detailWidth", detailWidth.toString());
  }, [detailWidth]);

  const isResizing = useRef(false);

  const startResize = useCallback((e: React.MouseEvent) => {
    isResizing.current = true;
    const startX = e.clientX;
    const startWidth = detailWidth;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isResizing.current) return;
      // 向左拖拽时，clientX 变小，面板宽度增加
      const deltaX = startX - moveEvent.clientX;
      const newWidth = Math.max(380, Math.min(800, startWidth + deltaX));
      setDetailWidth(newWidth);
    };

    const onMouseUp = () => {
      isResizing.current = false;
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.cursor = "default";
      document.body.style.userSelect = "auto";
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [detailWidth]);

  /* 会话查询序号：筛选框在加载中不锁输入，连续输入会并发多个查询，
     只认最新序号的响应，过期的直接丢弃 */
  const sessionsReqSeq = useRef(0);

  /* ── Load sessions (fresh, resets list) ── */
  const loadSessions = useCallback(async () => {
    const seq = ++sessionsReqSeq.current;
    setSessionsLoading(true);
    try {
      const data = await fetchSessions({
        device_sn: debouncedSn || undefined,
        user_id: debouncedUser || undefined,
        start_time: timeRange.start || undefined,
        end_time: timeRange.end || undefined,
        page_size: 20,
      });
      if (seq !== sessionsReqSeq.current) return;
      setSessions(data.items);
      setSessionsHasMore(data.has_more);
      setSessionsCursor(data.next_cursor);
    } finally {
      if (seq === sessionsReqSeq.current) setSessionsLoading(false);
    }
  }, [debouncedSn, debouncedUser, timeRange.start, timeRange.end]);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  /* ── Load more sessions (append) ── */
  const loadMoreSessions = async () => {
    if (!sessionsHasMore || sessionsCursor == null) return;
    const seq = ++sessionsReqSeq.current;
    setSessionsLoading(true);
    try {
      const data = await fetchSessions({
        device_sn: debouncedSn || undefined,
        user_id: debouncedUser || undefined,
        start_time: timeRange.start || undefined,
        end_time: timeRange.end || undefined,
        cursor: sessionsCursor,
        page_size: 20,
      });
      // 翻页期间筛选条件变了会触发新查询，本次追加已过期，丢弃
      if (seq !== sessionsReqSeq.current) return;
      // 去重 + 重排：分享链接直查插入的会话可能远比已加载页老，翻页加载出
      // 比它新的页时要让它沉回真实位置；翻到它所在页时服务端会再次返回它
      setSessions((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...data.items.filter((x) => !seen.has(x.id))]
          .sort((a, b) => b.id - a.id);
      });
      setSessionsHasMore(data.has_more);
      setSessionsCursor(data.next_cursor);
    } finally {
      if (seq === sessionsReqSeq.current) setSessionsLoading(false);
    }
  };

  /* ── 滚动到对话列表底部 ── */
  const scrollTurnsToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const el = turnListRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, []);

  /* ── Load turns for a session (fresh) ── */
  // API 返回最新优先（DESC），反转后按时间正序显示
  const loadTurns = useCallback(async (sessionId: number) => {
    setTurnsLoading(true);
    try {
      const data = await fetchTurns(sessionId, { page_size: 50 });
      setTurns([...data.items].reverse());
      setTurnsHasMore(data.has_more);
      setTurnsCursor(data.next_cursor);
      scrollTurnsToBottom();
      return data.items;
    } finally {
      setTurnsLoading(false);
    }
  }, [scrollTurnsToBottom]);

  /* ── 当前会话的抽取归属（已抽取 trace 集合 + 整设备清除时刻） ──
     随选中会话变化拉取；轮次重新加载（刷新按钮/实时流落库）时也会因
     loadTurns 触发的重渲染在下次切会话时更新，这里额外跟随 turns 长度刷新，
     让「静默超时抽取完成后手动刷新轮次」能看到标记变化。失败静默（调试辅助
     信息，不打扰主流程）。 */
  useEffect(() => {
    if (!selectedSession) {
      setExtractedTraces(null);
      return;
    }
    let stale = false;
    fetchExtractedTraces(selectedSession.device_sn, selectedSession.id)
      .then((d) => {
        if (!stale) setExtractedTraces(d.enabled ? toSessionExtraction(d) : null);
      })
      .catch(() => { if (!stale) setExtractedTraces(null); });
    return () => { stale = true; };
  }, [selectedSession, turns.length]);

  /* ── 当前会话设备的拉流状态持续监控 ──
     选中会话后每 1s 轮询头部拉流指示灯；弹窗打开时内部同频轮询，
     启停结果经 onStatusChange 即时回填这里。进行中请求不叠加；失败保留上次
     快照，只影响指示灯不打扰主流程。 */
  const streamDeviceSn = selectedSession?.device_sn ?? null;
  useEffect(() => {
    setStreamStatus(null);
    if (!streamDeviceSn) return;
    let stale = false;
    let inFlight = false;
    const load = async () => {
      if (inFlight || stale) return;
      inFlight = true;
      try {
        const d = await fetchStreamStatus(streamDeviceSn);
        if (!stale) setStreamStatus(d);
      } catch {
        /* 下轮再试 */
      } finally {
        inFlight = false;
      }
    };
    load();
    const timer = setInterval(load, 1000);
    return () => { stale = true; clearInterval(timer); };
  }, [streamDeviceSn]);

  /* ── Load more turns (prepend older) ── */
  const loadMoreTurns = async () => {
    if (!turnsHasMore || turnsCursor == null || !selectedSession) return;
    setTurnsLoading(true);
    try {
      const data = await fetchTurns(selectedSession.id, {
        cursor: turnsCursor,
        page_size: 50,
      });
      // API 返回更早的记录（DESC），反转后前插到列表顶部
      setTurns((prev) => [...[...data.items].reverse(), ...prev]);
      setTurnsHasMore(data.has_more);
      setTurnsCursor(data.next_cursor);
    } finally {
      setTurnsLoading(false);
    }
  };

  const handleDeleteSession = async (e: React.MouseEvent, s: Session) => {
    e.stopPropagation();
    if (s.is_online) {
      // 在线 session 不能删除，只能清除对话记录
      if (!await showConfirm("该设备当前在线，不能删除会话。\n确定要清除该会话的所有对话记录？")) return;
      try {
        await clearSessionTurns(s.id);
        // 清除后该会话已无对话，置空首末时间使按钮回到禁用态
        setSessions((prev) =>
          prev.map((x) =>
            x.id === s.id ? { ...x, first_turn_at: null, last_turn_at: null } : x
          )
        );
        if (selectedSession?.id === s.id) {
          setTurns([]);
          setSelectedTurn(null);
        }
      } catch (err: any) {
        alert(`清除失败: ${err.message}`);
      }
      return;
    }
    if (!await showConfirm("确定要删除这个会话及其所有记录吗？\n此操作不可恢复。")) return;
    try {
      await deleteSession(s.id);
      setSessions((prev) => prev.filter((x) => x.id !== s.id));
      if (selectedSession?.id === s.id) {
        setSelectedSession(null);
        setTurns([]);
        setSelectedTurn(null);
        // 清除 URL 参数
        const url = new URL(window.location.href);
        url.searchParams.delete("sessionId");
        url.searchParams.delete("turnId");
        window.history.replaceState({}, "", url);
      }
    } catch (err) {
      alert("删除失败，请重试");
    }
  };

  /* ── 设备显示名称：名称挂在设备档案上，同设备的所有会话一起更新 ── */
  const handleRenameDevice = async (e: React.MouseEvent, s: Session) => {
    e.stopPropagation();
    const input = window.prompt(
      `设备 ${s.device_sn} 的显示名称（留空清除）：`,
      s.device_name ?? ""
    );
    if (input === null) return; // 取消
    const name = input.trim();
    try {
      await updateDeviceName(s.device_sn, name);
      setSessions((prev) =>
        prev.map((x) =>
          x.device_sn === s.device_sn ? { ...x, device_name: name || null } : x
        )
      );
      setSelectedSession((prev) =>
        prev && prev.device_sn === s.device_sn
          ? { ...prev, device_name: name || null }
          : prev
      );
    } catch (err: any) {
      alert(`设置设备名称失败: ${err.message}`);
    }
  };

  const handleForceNewSession = async (e: React.MouseEvent, s: Session) => {
    e.stopPropagation();
    if (!await showConfirm("确定要为该设备开启一个新 Session 吗？\n当前 Session 的对话记录会保留，后续对话将在新 Session 中进行，LLM 上下文从零开始。")) return;
    try {
      const result = await forceNewSession(s.id, s.device_sn);
      // 刷新会话列表以显示新 session
      await loadSessions();
      // 自动选中新 session
      const newId = result.new_session_id;
      setSessions((prev) => {
        const newSession = prev.find((x) => x.id === newId);
        if (newSession) setSelectedSession(newSession);
        return prev;
      });
      setTurns([]);
      setSelectedTurn(null);
    } catch (err: any) {
      alert(`新建会话失败: ${err.message}`);
    }
  };

  /* ── Select a session ── */
  const selectSession = (s: Session) => {
    setSelectedSession(s);
    setSelectedTurn(null);
    loadTurns(s.id);
    // 顺手刷新名字映射：期间可能有人报了名字/改了名
    reloadSpeakerNames();
  };

  /* ── Trace lookup：按 trace_id 定位会话+轮次，翻页直到列表里有这张卡片 ── */
  const lookupTurnByTrace = useCallback(async (rawId?: string): Promise<boolean> => {
    const tid = (rawId ?? filterTrace).trim();
    if (!tid) return false;
    setTraceLoading(true);
    try {
      const result = await fetchTurnByTrace(tid);
      if (!result.session) {
        alert("找到了轮次但所属会话已不存在");
        return false;
      }
      setSelectedSession(result.session);
      setSessions((prev) => {
        const exists = prev.some((s) => s.id === result.session.id);
        return exists ? prev : [result.session, ...prev];
      });
      // API 最新优先，反转成时间正序；目标不在首页时继续向更早翻页
      const first = await fetchTurns(result.session.id, { page_size: 50 });
      let items = [...first.items].reverse();
      let hasMore = first.has_more;
      let cursor = first.next_cursor;
      if (!items.some((t) => t.id === result.turn.id)) {
        const older: Turn[] = [];
        while (hasMore && cursor != null) {
          const data = await fetchTurns(result.session.id, { cursor, page_size: 50 });
          older.unshift(...[...data.items].reverse());
          hasMore = data.has_more;
          cursor = data.next_cursor;
          if (data.items.some((t) => t.id === result.turn.id)) break;
        }
        items = [...older, ...items];
      }
      setTurns(items);
      setTurnsHasMore(hasMore);
      setTurnsCursor(cursor);
      setSelectedTurn(result.turn);
      setTurnScrollNonce((n) => n + 1);
      return true;
    } catch {
      alert("未找到该 Trace ID 对应的记录");
      return false;
    } finally {
      setTraceLoading(false);
    }
  }, [filterTrace]);

  const handleTraceLookup = () => {
    void lookupTurnByTrace();
  };

  /* 日志页 Trace → 对话分析对应轮次。当前已选中同一轮时只切页并滚动，免重复查询 */
  const openConversationWithTrace = (traceId: string) => {
    const tid = traceId.trim();
    if (!tid) return;
    setFilterTrace(tid);
    setActiveTab("conversations");
    if (selectedTurn?.trace_id === tid) {
      setTurnScrollNonce((n) => n + 1);
      return;
    }
    void lookupTurnByTrace(tid);
  };

  useEffect(() => {
    if (!turnScrollNonce || activeTab !== "conversations" || !selectedTurn) return;
    const turnId = selectedTurn.id;
    const id = requestAnimationFrame(() => {
      document.querySelector(`[data-turn-id="${turnId}"]`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    return () => cancelAnimationFrame(id);
  }, [turnScrollNonce, activeTab, selectedTurn]);

  /* ── SSE Live Streaming ── */
  useEffect(() => {
    let evtSource: EventSource | null = null;


    if (selectedSession?.is_online && liveStreamEnabled) {
      evtSource = new EventSource(`${LIVE_CONVERSATIONS_API_BASE}/sessions/${selectedSession.id}/stream?device_sn=${encodeURIComponent(selectedSession.device_sn)}`);
      
      evtSource.onmessage = async (e) => {
        // SSE comments (: ping) won't trigger onmessage, only valid data lines
        try {
          const data = JSON.parse(e.data);
          // 打断场景下两轮的事件会交错到达（新轮 query 之后仍可能收到旧轮的
          // reply_chunk/done），一律用 trace_id 找到属于自己的卡片再更新
          if (data.event === "query") {
             // 新轮开始：已有卡片（被打断轮 / 还在落库的上一轮）降级为
             // "等待保存"，原地保留到各自的 done 到达，避免半截回复闪没
             setLiveTurns(prev => [
               ...prev.map(t => ({ ...t, finalizing: true })),
               {
                 id: -1,
                 query: data.text,
                 reply_text: "",
                 intent_source: null,
                 intent_name: null,
                 command_type: null,
                 trace_id: data.trace_id
               }
             ]);
          } else if (data.event === "reply_chunk") {
             // 风控命中后不再追加原文 chunk（拦截时刻可能仍有在途事件迟到）
             setLiveTurns(prev => prev.map(t => t.trace_id === data.trace_id && !t.moderated
               ? { ...t, reply_text: (t.reply_text || "") + data.text } : t));
          } else if (data.event === "moderation") {
             // 输出侧风控命中：已输出的原文改为"被拦截"展示，回复换成替代话术。
             // 模型层命中时首个事件 replacement_text 为 null（话术还在生成中，
             // 之后 moderation_chunk 增量追加），播报完成后同名事件带完整文本定稿
             setLiveTurns(prev => prev.map(t => t.trace_id === data.trace_id ? {
               ...t,
               moderated: true,
               moderation_source: data.source ?? null,
               moderation_original_text: data.original_text ?? "",
               moderation_checked_text: data.checked_text ?? null,
               reply_text: data.replacement_text ?? "",
             } : t));
          } else if (data.event === "moderation_chunk") {
             // 风控替代话术的流式增量（仅已标记 moderated 的轮次）
             setLiveTurns(prev => prev.map(t => t.trace_id === data.trace_id && t.moderated
               ? { ...t, reply_text: (t.reply_text || "") + data.text } : t));
          } else if (data.event === "intent") {
             setLiveTurns(prev => prev.map(t => t.trace_id === data.trace_id ? {
               ...t,
               intent_source: data.source,
               intent_name: data.name,
               command_type: data.command,
               speaker_id: data.speaker_id ?? null,
               speaker_name: data.speaker_name ?? null,
               speaker_conflict_kind: data.speaker_conflict_kind ?? null,
               speaker_suspected: data.speaker_suspected ?? null,
               identity_debug: data.identity_debug ?? null,
             } : t));
           } else if (data.event === "done" || data.event === "error") {
              // done/error 都表示该轮 persist 已完成（异常轮次也落库，带
              // error_message），DB 数据已就绪：先拉取列表再移除自己的实时
              // 卡片，两个 setState 同批渲染，卡片原地换成历史卡片。
              // 挂到串行链上执行（见 doneRefreshChainRef）：打断场景下多个
              // done 先后到达，并发拉取的响应乱序返回会让旧快照覆盖新列表
              if (data.event === "error") console.error("SSE error event:", data.message);
              doneRefreshChainRef.current = doneRefreshChainRef.current.then(async () => {
                try {
                  const result = await fetchTurns(selectedSession.id, { page_size: 50 });
                  setTurns([...result.items].reverse());
                  setTurnsHasMore(result.has_more);
                  setTurnsCursor(result.next_cursor);
                  setLiveTurns(prev => prev.filter(t => t.trace_id !== data.trace_id));
                  scrollTurnsToBottom();
                  // 该在线会话刚产生对话，更新列表中的首末对话时间，
                  // 使「截断新建 / 清除」按钮及时从禁用变为可点
                  if (result.items.length > 0) {
                    const newest = result.items[0].created_at;
                    const oldest = result.items[result.items.length - 1].created_at;
                    setSessions((prev) =>
                      prev.map((x) =>
                        x.id === selectedSession.id
                          ? { ...x, first_turn_at: x.first_turn_at ?? oldest, last_turn_at: newest }
                          : x
                      )
                    );
                  }
                } catch (err) {
                  // 拉取失败不能让链断掉（后续 done 还要走这条链）；
                  // 本轮卡片保留在"保存中"状态，等下一次 done 刷新时一并换掉
                  console.error("done 后刷新对话列表失败:", err);
                }
              });
           }
        } catch (err) {
          // Ignore JSON parse errors for non-JSON messages if any
        }
      };

      evtSource.onerror = (e) => {
        // Automatically reconnects on close/error, but we might log it
        console.warn("SSE connection error", e);
      };
    }

    return () => {
      if (evtSource) {
        evtSource.close();
      }
      // 连接关闭后收不到剩余的 done，在途卡片等不到移除时机，直接清掉
      setLiveTurns([]);
    };
  }, [selectedSession, liveStreamEnabled, loadTurns]);

  /* ── Auto-scroll turn-list when streaming ── */
  const handleTurnListScroll = useCallback(() => {
    const el = turnListRef.current;
    if (!el) return;
    // At bottom = within 1px of the end; any scroll up disables auto-scroll
    userScrolledUpRef.current = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  }, []);

  useEffect(() => {
    if (liveTurns.length === 0) return;
    if (userScrolledUpRef.current) return;
    const el = turnListRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [liveTurns]);

  /* ── 筛选条件同步到 URL（不刷新页面） ── */
  useEffect(() => {
    const params = new URLSearchParams();
    if (debouncedSn) params.set("sn", debouncedSn);
    if (debouncedUser) params.set("user", debouncedUser);
    if (filterTrace) params.set("trace", filterTrace);
    if (timeRange.start) params.set("start", timeRange.start);
    if (timeRange.end) params.set("end", timeRange.end);
    if (selectedSession) params.set("sessionId", selectedSession.id.toString());
    if (selectedTurn) params.set("turnId", selectedTurn.id.toString());
    
    const qs = params.toString();
    const newUrl = qs ? `?${qs}` : window.location.pathname;
    window.history.replaceState(null, "", newUrl);
  }, [debouncedSn, debouncedUser, filterTrace, timeRange.start, timeRange.end, selectedSession, selectedTurn]);

  /* ── 刷新后恢复选中状态 ── */
  const restoredSessionRef = useRef(false);
  const restoredTurnRef = useRef(false);

  useEffect(() => {
    if (restoredSessionRef.current || !initSessionId || sessions.length === 0) return;
    restoredSessionRef.current = true;
    const s = sessions.find((s) => s.id.toString() === initSessionId);
    if (s) {
      setSelectedSession(s);
      loadTurns(s.id);
      return;
    }
    // 目标会话不在首页列表里（老会话默认没加载）：按 id 直查后插入列表并选中
    (async () => {
      try {
        const fetched = await fetchSessionById(Number(initSessionId));
        setSessions((prev) =>
          prev.some((x) => x.id === fetched.id)
            ? prev
            : [...prev, fetched].sort((a, b) => b.id - a.id));
        setSelectedSession(fetched);
        // 注入的会话通常排在已加载列表末尾（它比首页的都老），滚动到它让用户看得见
        requestAnimationFrame(() => {
          document.querySelector(".session-card.active")
            ?.scrollIntoView({ block: "center" });
        });
        loadTurns(fetched.id);
      } catch {
        /* 会话已被删除等场景：保持默认列表即可 */
      }
    })();
  }, [sessions, initSessionId, loadTurns]);

  useEffect(() => {
    if (restoredTurnRef.current || !initTurnId || turns.length === 0) return;
    // 只对分享链接指向的会话做恢复，避免用户中途手动切会话时误翻页
    if (initSessionId && selectedSession?.id.toString() !== initSessionId) return;
    const t = turns.find((t) => t.id.toString() === initTurnId);
    if (t) {
      setSelectedTurn(t);
      restoredTurnRef.current = true;
      setTurnScrollNonce((n) => n + 1);
      return;
    }
    // 目标轮次不在已加载分页里：继续向更早翻页直到加载到它（或翻完为止）
    if (turnsHasMore && turnsCursor != null && !turnsLoading) {
      loadMoreTurns();
    }
  }, [turns, initTurnId, initSessionId, selectedSession, turnsHasMore, turnsCursor, turnsLoading]);


  const isLoading = sessionsLoading || traceLoading;

  return (
    <div className="app">
      <header className="header">
        <h1>
          🎙️ 控制台
          <span className="app-version" data-tip="前端版本">v{__APP_VERSION__}</span>
        </h1>
        <div className="main-tabs">
          <button 
            className={`main-tab ${activeTab === 'conversations' ? 'active' : ''}`}
            onClick={() => setActiveTab('conversations')}
          >
            对话分析
          </button>
          <button
            className={`main-tab ${activeTab === 'deviceControl' ? 'active' : ''}`}
            onClick={() => setActiveTab('deviceControl')}
          >
            设备动作下发
          </button>
          <button
            className={`main-tab ${activeTab === 'logs' ? 'active' : ''}`}
            onClick={() => setActiveTab('logs')}
          >
            后端日志
          </button>
          <button
            className={`main-tab ${activeTab === 'traffic' ? 'active' : ''}`}
            onClick={() => setActiveTab('traffic')}
            data-tip="person_id 拉流并发（同时开着几路人脸识别视频流），TTS / agent 等外部调用的每分钟访问次数与失败趋势"
          >
            流量监控
          </button>
          <button
            className={`main-tab ${activeTab === 'vision' ? 'active' : ''}`}
            onClick={() => setActiveTab('vision')}
            data-tip="person_id 视觉识别仪表盘（实时视频、身份识别、底库管理）"
          >
            视觉识别
          </button>
          <button
            className={`main-tab ${activeTab === 'videos' ? 'active' : ''}`}
            onClick={() => setActiveTab('videos')}
            data-tip="拉流录像查询、预览与下载（按开始时间范围）"
          >
            视频录像
          </button>
          <button
            className={`main-tab ${activeTab === 'identityCalls' ? 'active' : ''}`}
            onClick={() => setActiveTab('identityCalls')}
            data-tip="person_id「当前镜头前是谁」每次查询的记录（调用来源、设备上下文、返回结果），按设备 / trace_id / 时间过滤"
          >
            识别调用
          </button>
          <button
            className={`main-tab ${activeTab === 'apiTest' ? 'active' : ''}`}
            onClick={() => setActiveTab('apiTest')}
            data-tip="内容风控、ASR 语音识别、VAD 触发调参、COS 音频回放、主动交互状态清理等与生产同款链路的在线探测"
          >
            API 测试
          </button>
          <button
            className={`main-tab ${activeTab === 'config' ? 'active' : ''}`}
            onClick={() => setActiveTab('config')}
          >
            系统配置
          </button>
        </div>
      </header>

      {activeTab === 'conversations' ? (
        <>
          <div className="layout-outer">
            <div className="layout-left">
          {/* ── Filter Bar ── */}
          <div className="filter-bar">
        <div className="filter-group">
          <label>设备</label>
          <div className="input-wrap sn">
            <input
              type="text"
              placeholder="SN 或名称，支持部分匹配"
              value={filterSn}
              onChange={(e) => setFilterSn(e.target.value)}
            />
            {filterSn && <button className="input-clear" onClick={() => setFilterSn("")}>×</button>}
          </div>
        </div>
        <div className="filter-group">
          <label>用户 ID</label>
          <div className="input-wrap">
            <input
              type="text"
              placeholder="用户 ID"
              value={filterUser}
              onChange={(e) => setFilterUser(e.target.value)}
            />
            {filterUser && <button className="input-clear" onClick={() => setFilterUser("")}>×</button>}
          </div>
        </div>
        <div className="filter-group">
          <label>Trace ID</label>
          <div className="input-wrap">
            <input
              type="text"
              placeholder="回车直接查询"
              value={filterTrace}
              onChange={(e) => setFilterTrace(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleTraceLookup();
              }}
              onBlur={handleTraceLookup}
            />
            {filterTrace && <button className="input-clear" onClick={() => setFilterTrace("")}>×</button>}
          </div>
        </div>
        <TimeRangePicker
          value={timeRange}
          onChange={setTimeRange}
          disabled={isLoading}
        />
        <button
          className={`filter-online-btn ${filterOnline ? "active" : ""}`}
          onClick={() => {
            const val = !filterOnline;
            setFilterOnline(val);
            localStorage.setItem("filterOnline", String(val));
          }}
          data-tip={filterOnline ? "显示全部会话" : "仅显示在线会话"}
        >
          <span className={`online-dot ${filterOnline ? "online" : ""}`} />
          在线
        </button>
        {isLoading && <div className="spinner" />}
      </div>

      <div className="layout">
        {/* 左侧：会话列表 */}
        <aside className="sidebar">
          <div className="session-list">
            {sessions.filter(s => !filterOnline || s.is_online).map((s) => (
              <div
                key={s.id}
                className={`session-card ${selectedSession?.id === s.id ? "active" : ""}`}
                onClick={() => selectSession(s)}
              >
                <div className="session-header-row">
                  <div className="session-sn">
                    <span className={`online-dot ${s.is_online ? "online" : ""}`} data-tip={s.is_online ? "在线" : "离线"} />
                    {s.device_name || s.device_sn}
                  </div>
                  <div className="session-actions">
                    <button
                      className="session-action-btn"
                      onClick={(e) => handleRenameDevice(e, s)}
                      data-tip="设置设备显示名称"
                    >
                      ✏️
                    </button>
                    {s.is_online && (
                      <button
                        className="session-action-btn new-session"
                        onClick={(e) => handleForceNewSession(e, s)}
                        disabled={!s.first_turn_at}
                        data-tip={s.first_turn_at ? "截断当前会话并新建（清空上下文）" : "当前会话暂无对话，无需新建"}
                      >
                        🔄
                      </button>
                    )}
                    <button
                      className={`session-delete-btn ${s.is_online ? "clear-only" : ""}`}
                      onClick={(e) => handleDeleteSession(e, s)}
                      disabled={s.is_online && !s.first_turn_at}
                      data-tip={s.is_online ? (s.first_turn_at ? "清除对话记录" : "当前会话暂无对话") : "删除会话"}
                    >
                      {s.is_online ? "🧹" : "🗑️"}
                    </button>
                  </div>
                </div>
                <div className="session-meta">
                  <span>👤 {s.user_id || "-"}</span>
                  <span data-tip={s.client_ip ? `客户端 IP: ${s.client_ip}` : undefined}>
                    📍 {s.location || s.client_ip || "-"}
                  </span>
                </div>
                <div className="session-time">
                  {s.first_turn_at ? (
                    <>
                      {formatTime(s.first_turn_at)}
                      {s.last_turn_at && s.last_turn_at !== s.first_turn_at && (
                        <> ~ {formatTime(s.last_turn_at)}</>
                      )}
                    </>
                  ) : (
                    formatTime(s.last_active_at)
                  )}
                </div>
              </div>
            ))}
            {sessions.length === 0 && !sessionsLoading && (
              <div className="empty">暂无会话记录</div>
            )}
            {sessionsLoading && sessions.length === 0 && (
              <div className="empty">
                <div className="spinner" />
              </div>
            )}
          </div>

          {sessionsHasMore && (
            <div className="load-more-wrap">
              <button
                className="load-more"
                disabled={sessionsLoading}
                onClick={loadMoreSessions}
              >
                {sessionsLoading ? (
                  <span className="spinner inline" />
                ) : (
                  "加载更多"
                )}
              </button>
            </div>
          )}
        </aside>

        {/* 中间：对话列表 */}
        <main className="content">
          {selectedSession ? (
            <>
              <div className="content-header">
                {/* 第一行：会话标题 + 会话级操作（右对齐） */}
                <div className="content-header-top">
                  <h2>
                    会话 #{selectedSession.id} — {
                      selectedSession.device_name
                        ? `${selectedSession.device_name} (${selectedSession.device_sn})`
                        : selectedSession.device_sn
                    }
                    <span className="header-user">👤 {selectedSession.user_id || "-"}</span>
                  </h2>
                  <div className="content-header-actions">
                    {selectedSession.is_online && (
                      <button
                        className={`live-stream-btn raw-record-btn ${rawRecording ? "recording" : ""}`}
                        disabled={rawRecLoading}
                        data-tip={rawRecording
                          ? "正在录制 VAD 前的原始拾音（1s 无数据自动分段存入 COS），点击停止"
                          : "录制喂给 VAD 的原始拾音（调试 VAD 用）：自动分段存入 COS 并关联本会话，超时 30 分钟自动停止"}
                        onClick={toggleRawRecording}
                      >
                        <span className={`raw-record-dot ${rawRecording ? "on" : ""}`} />
                        {rawRecLoading ? "处理中..." : rawRecording ? "录制中" : "录制拾音"}
                      </button>
                    )}
                    <button
                      className="live-stream-btn"
                      data-tip="查看本会话已录制的原始拾音分段（含 VAD 激活区间标注）"
                      onClick={() => setRawAudioDialog({
                        sessionId: selectedSession.id,
                        deviceSn: selectedSession.device_sn,
                      })}
                    >
                      🎞️ 原始音频
                    </button>
                    {selectedSession.is_online && (
                      <button
                        className={`live-stream-btn ${liveStreamEnabled ? "active" : ""}`}
                        data-tip="开启后无需刷新即可查看该在线设备的实时对话流"
                        onClick={() => {
                          const val = !liveStreamEnabled;
                          setLiveStreamEnabled(val);
                          localStorage.setItem("liveStreamEnabled", String(val));
                        }}
                      >
                        <span className={`live-dot ${liveStreamEnabled ? "active" : ""}`} />
                        实时反馈
                      </button>
                    )}
                  </div>
                </div>
                {/* 第二行：设备工具条（按设备维度的查看/操作入口，统一小按钮样式） */}
                <div className="content-header-toolbar">
                  <button
                    className="roster-open-btn"
                    data-tip="查看/编辑该设备所属家庭的花名册"
                    onClick={() => setRosterDeviceSn(selectedSession.device_sn)}
                  >
                    👨‍👩‍👧‍👦 花名册
                  </button>
                  <button
                    className="roster-open-btn"
                    data-tip="查看该设备所属家庭的记忆条目（B 类 key 树 + A 类分页表）"
                    onClick={() => setMemoryDeviceSn(selectedSession.device_sn)}
                  >
                    🧠 记忆查询
                  </button>
                  <button
                    className="roster-open-btn"
                    data-tip="查看该设备所属家庭的记忆抽取/应用运行日志（触发原因、LLM 输出、写入统计）"
                    onClick={() => setIngestDialog({ deviceSn: selectedSession.device_sn })}
                  >
                    📋 抽取记录
                  </button>
                  <button
                    className="roster-open-btn"
                    data-tip="触发该设备的引导式人脸注册（未拉流会自动开启摄像头，注册过程由设备语音引导）"
                    onClick={() => setFaceRegDeviceSn(selectedSession.device_sn)}
                  >
                    📷 注册人脸
                  </button>
                  <button
                    className="roster-open-btn"
                    data-tip="跳转到后端日志页，按该设备号精确过滤"
                    onClick={() => openLogsWith({ deviceSn: selectedSession.device_sn })}
                  >
                    📜 查日志
                  </button>
                  {streamStatus?.enabled && (
                    <button
                      className="roster-open-btn stream-open-btn"
                      data-tip={{
                        on: "摄像头拉流中，点击查看详情或关闭",
                        warn: "拉流已开启但视频流未连上（重连/恢复中），点击查看",
                        off: "摄像头未拉流，点击开启",
                        unknown: "person_id 服务不可达，拉流状态未知",
                      }[deriveStreamState(streamStatus)]}
                      onClick={() => setStreamDialogSn(selectedSession.device_sn)}
                    >
                      <span className={`stream-dot ${deriveStreamState(streamStatus)}`} />
                      {deriveStreamState(streamStatus) === "on" ? "拉流中" : "拉流"}
                    </button>
                  )}
                </div>
              </div>

              <div className="turn-list" ref={turnListRef} onScroll={handleTurnListScroll}>
                {extractedTraces?.erasedAt && (
                  <div className="turn-list-notice"
                       data-tip="整设备记忆清除会删掉全部记忆条目，并把该家庭抽取运行日志里的对话原文与抽取结果抹掉（只留哪些轮次进过抽取的骨架）；清除时还在缓冲中未抽取的轮次直接丢弃，不会再抽取">
                    🧹 该会话的抽取结果已于 {formatTime(extractedTraces.erasedAt)} 随整设备记忆清除被删除；
                    清除前未抽取的轮次已丢弃（标「已丢弃」），不是抽取没触发
                  </div>
                )}
                {turnsHasMore && (
                  <div className="load-more-wrap">
                    <button
                      className="load-more"
                      disabled={turnsLoading}
                      onClick={loadMoreTurns}
                    >
                      {turnsLoading ? (
                        <span className="spinner inline" />
                      ) : (
                        "加载更早的记录"
                      )}
                    </button>
                  </div>
                )}
                {turns.map((t, i) => t.kind === "wake" ? (
                  <div
                    key={t.id}
                    data-turn-id={t.id}
                    className={`turn-card wake-turn${selectedTurn?.id === t.id ? " active" : ""}`}
                    onClick={() => setSelectedTurn(t)}
                  >
                    <span className="wake-icon">🔔</span>
                    <TurnKindBadge kind={t.kind} />
                    <span className="wake-text">
                      {/* 应答音由客户端本地播放, 新的唤醒行没有 reply_text/error_message,
                          只展示"设备唤醒"; 带应答/失败信息的是云端播应答时期的存量行 */}
                      {t.query
                        ? <>识别到唤醒语「{t.query}」（未进入对话）</>
                        : <>设备唤醒{t.reply_text
                            ? <>，应答「{t.reply_text}」</>
                            : null}{t.error_message
                            ? <span className="wake-fail">（应答播报失败）</span>
                            : null}</>}
                    </span>
                    <TurnTimeLink turn={t} deviceSn={selectedSession.device_sn} nextCreatedAt={turns[i + 1]?.created_at} onOpen={openLogsWith} />
                    <button
                      className="turn-delete-btn"
                      data-tip="删除这条唤醒记录"
                      onClick={async (e) => {
                        e.stopPropagation();
                        if (!await showConfirm("确定删除这条唤醒记录？")) return;
                        try {
                          await deleteTurn(t.id);
                          setTurns(prev => prev.filter(x => x.id !== t.id));
                        } catch (err: any) {
                          alert(`删除失败: ${err.message}`);
                        }
                      }}
                    >
                      ×
                    </button>
                  </div>
                ) : t.kind === "noise" ? (
                  <div
                    key={t.id}
                    data-turn-id={t.id}
                    className={`turn-card wake-turn noise-turn${selectedTurn?.id === t.id ? " active" : ""}`}
                    onClick={() => setSelectedTurn(t)}
                  >
                    <span className="wake-icon">🔇</span>
                    <TurnKindBadge kind={t.kind} />
                    <span className="wake-text"
                          data-tip="VAD 判定有人声但 ASR 识别结果为空（误触发/环境噪音/听不清）">
                      拾音未识别
                    </span>
                    {t.input_audio_cos_key ? (
                      <audio
                        controls
                        preload="none"
                        className="noise-audio"
                        src={`${CONVERSATIONS_API_BASE}/media?key=${encodeURIComponent(t.input_audio_cos_key)}`}
                      />
                    ) : (
                      <span className="wake-text">（无语音留档）</span>
                    )}
                    <span
                      className={`trace ${t.trace_id ? "trace-jump" : ""}`}
                      data-tip={t.trace_id ? "跳转到后端日志页，按此 Trace ID 精确过滤" : undefined}
                      onClick={() => t.trace_id && openLogsWith({ traceId: t.trace_id })}
                    >
                      trace: {t.trace_id || "-"}
                    </span>
                    <TurnTimeLink turn={t} deviceSn={selectedSession.device_sn} nextCreatedAt={turns[i + 1]?.created_at} onOpen={openLogsWith} />
                    <button
                      className="turn-delete-btn"
                      data-tip="删除这条拾音记录"
                      onClick={async (e) => {
                        e.stopPropagation();
                        if (!await showConfirm("确定删除这条拾音记录？")) return;
                        try {
                          await deleteTurn(t.id);
                          setTurns(prev => prev.filter(x => x.id !== t.id));
                        } catch (err: any) {
                          alert(`删除失败: ${err.message}`);
                        }
                      }}
                    >
                      ×
                    </button>
                  </div>
                ) : (
                  <div
                    key={t.id}
                    data-turn-id={t.id}
                    className={`turn-card ${selectedTurn?.id === t.id ? "active" : ""}`}
                    onClick={() => setSelectedTurn(t)}
                  >
                    <div className="turn-query">
                      <span className="turn-icon">👤</span>
                      <span className="turn-text">{t.query || "(无输入)"}</span>
                      <SpeakerBadge speakerId={t.speaker_id} speakerName={t.speaker_name}
                        kind={t.speaker_conflict_kind} suspected={t.speaker_suspected}
                        debug={t.identity_debug} names={speakerNames}
                        onShowDebug={setIdentityDebugShown} />
                      <TurnSpeakerLabel
                        turnId={t.id}
                        personId={t.labeled_speaker_id}
                        personName={t.labeled_speaker_name}
                        names={speakerNames}
                        members={rosterMembers}
                        rosterError={rosterError}
                        rosterLoading={rosterLoading}
                        onSaved={applySpeakerLabel}
                      />
                    </div>
                    <div className="turn-reply">
                      <span className="turn-icon">🤖</span> 
                      {t.moderated ? (
                        <span className="turn-text">
                          {t.moderation_original_text && (
                            <span className="moderation-original"
                                  data-tip="风控拦截的原始输出（已打断播报，不进对话历史）">
                              {t.moderation_original_text}
                            </span>
                          )}
                          <span className="moderation-replacement"
                                data-tip="风控替代话术（实际播报并写入对话历史的文本）">
                            {t.reply_text || "(无回复)"}
                          </span>
                        </span>
                      ) : (
                        <span className="turn-text">{t.reply_text || "(无回复)"}</span>
                      )}
                    </div>
                    {t.error_message && (
                      <div className="turn-error"
                           data-tip="本轮处理异常，回复可能不完整或未播报">
                        ⚠️ {t.error_message}
                      </div>
                    )}
                    <div className="turn-footer">
                      <TurnKindBadge kind={t.kind} />
                      {t.intent_source && (
                        <span className={`badge ${t.intent_source}`}>
                          {t.intent_source}
                        </span>
                      )}
                      {t.intent_name && (
                        <span className="badge intent">{t.intent_name}</span>
                      )}
                      {t.moderated && (
                        <span className="badge moderation"
                              data-tip={`输出被内容风控拦截并替换（命中层：${t.moderation_source === "rule" ? "正则规则" : "风控模型"}）`}>
                          🛡️ 风控替换
                        </span>
                      )}
                      {t.interrupted && (
                        <span className="badge interrupted"
                              data-tip="被后续语音或唤醒打断，不进后续对话。设备上已播出的半截回复仍留在这里">
                          ⏹️ 被打断
                        </span>
                      )}
                      {t.tool_names && (
                        <span className="badge tool">🔧 {t.tool_names}</span>
                      )}
                      <span
                        className={`trace ${t.trace_id ? "trace-jump" : ""}`}
                        data-tip={t.trace_id ? "跳转到后端日志页，按此 Trace ID 精确过滤" : undefined}
                        onClick={(e) => {
                          if (!t.trace_id) return;
                          e.stopPropagation();
                          openLogsWith({ traceId: t.trace_id });
                        }}
                      >
                        trace: {t.trace_id || "-"}
                      </span>
                      {extractedTraces && (
                        t.trace_id && extractedTraces.traces.has(t.trace_id) ? (
                          extractedTraces.erased[t.trace_id] ? (
                            <button
                              className="turn-ingest-btn erased"
                              data-tip={`这轮对话进过抽取批次，抽取结果已于 ${formatTime(extractedTraces.erased[t.trace_id])} 随整设备记忆清除被删除；点击查看只剩骨架（无原文/结果）的抽取记录`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setIngestDialog({
                                  deviceSn: selectedSession.device_sn,
                                  sessionId: selectedSession.id,
                                  traceId: t.trace_id,
                                });
                              }}
                            >
                              🧹 已抽取·结果已清除
                            </button>
                          ) : (
                            <button
                              className="turn-ingest-btn"
                              data-tip="这轮对话已进入抽取批次，点击查看对应的抽取记录（可能与同批其他轮次一起抽取）"
                              onClick={(e) => {
                                e.stopPropagation();
                                setIngestDialog({
                                  deviceSn: selectedSession.device_sn,
                                  sessionId: selectedSession.id,
                                  traceId: t.trace_id,
                                });
                              }}
                            >
                              📋 已抽取
                            </button>
                          )
                        ) : turnBeforeErase(t.created_at, extractedTraces.erasedAt) ? (
                          <span className="badge not-extracted discarded"
                                data-tip={`这轮对话在 ${formatTime(extractedTraces.erasedAt)} 整设备记忆清除时尚未抽取，随清除一并丢弃，不会再进入抽取批次`}>
                            已丢弃
                          </span>
                        ) : (
                          <span className="badge not-extracted"
                                data-tip="这轮对话尚未进入任何抽取批次（可能还在缓冲中，攒满批或静默超时后触发）">
                            未抽取
                          </span>
                        )
                      )}
                      <TurnTimeLink turn={t} deviceSn={selectedSession.device_sn} nextCreatedAt={turns[i + 1]?.created_at} onOpen={openLogsWith} />
                      <button
                        className="turn-delete-btn"
                        data-tip="删除这条对话记录"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (!await showConfirm("确定删除这条对话记录？")) return;
                          try {
                            await deleteTurn(t.id);
                            setTurns(prev => prev.filter(x => x.id !== t.id));
                            if (selectedTurn?.id === t.id) setSelectedTurn(null);
                          } catch (err: any) {
                            alert(`删除失败: ${err.message}`);
                          }
                        }}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
                {turns.length === 0 && !turnsLoading && liveTurns.length === 0 && (
                  <div className="empty">暂无对话记录</div>
                )}
                {turnsLoading && turns.length === 0 && (
                  <div className="empty">
                    <div className="spinner" />
                  </div>
                )}
                {liveTurns.map((lt) => (
                  <div className="turn-card live-turn" key={lt.trace_id}>
                    <div className="turn-query">
                      <span className="turn-icon">👤</span>
                      <span className="turn-text">{lt.query || "(正在输入...)"}</span>
                      <SpeakerBadge speakerId={lt.speaker_id} speakerName={lt.speaker_name}
                        kind={lt.speaker_conflict_kind} suspected={lt.speaker_suspected}
                        debug={lt.identity_debug} names={speakerNames}
                        onShowDebug={setIdentityDebugShown} />
                    </div>
                    <div className="turn-reply">
                      <span className="turn-icon">🤖</span>
                      {lt.moderated ? (
                        <span className="turn-text">
                          {lt.moderation_original_text && (
                            <span className="moderation-original"
                                  data-tip="风控拦截的原始输出（已打断播报，不进对话历史）">
                              {lt.moderation_original_text}
                            </span>
                          )}
                          <span className="moderation-replacement"
                                data-tip="风控替代话术（实际播报并写入对话历史的文本）">
                            {lt.reply_text}
                          </span>
                        </span>
                      ) : (
                        <span className="turn-text">{lt.reply_text || (lt.finalizing ? "" : <span className="blinking-cursor">|</span>)}</span>
                      )}
                    </div>
                    <div className="turn-footer">
                      <TurnKindBadge kind={lt.kind || "chat"} />
                      {lt.intent_source && (
                        <span className={`badge ${lt.intent_source}`}>
                          {lt.intent_source}
                        </span>
                      )}
                      {lt.intent_name && (
                        <span className="badge intent">{lt.intent_name}</span>
                      )}
                      {lt.moderated && (
                        <span className="badge moderation"
                              data-tip={`输出被内容风控拦截并替换（命中层：${lt.moderation_source === "rule" ? "正则规则" : "风控模型"}）`}>
                          🛡️ 风控替换
                        </span>
                      )}
                      {lt.finalizing
                        ? <span className="trace live-badge">💾 已停止，保存中...</span>
                        : <span className="trace live-badge">🔴 正在实时输出...</span>}
                    </div>
                  </div>
                ))}
              </div>

              {selectedSession.is_online && (
                <div className="test-input-panel">
                  <div className="test-input-controls">
                    <input
                      type="text"
                      className="test-input-field"
                      placeholder={liveStreaming ? "输入后发送将打断当前回复..." : "输入测试文本..."}
                      value={testInputText}
                      onChange={(e) => setTestInputText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && testInputText.trim() && !testInputLoading) {
                          const doSubmit = async () => {
                            // Jump to bottom and re-enable auto-scroll
                            userScrolledUpRef.current = false;
                            const el = turnListRef.current;
                            if (el) el.scrollTop = el.scrollHeight;
                            setTestInputLoading(true);
                            try {
                              await testSessionInput(selectedSession.id, selectedSession.device_sn, testInputText.trim(), testInputWithTts);
                              setTestInputText("");
                            } catch (err: any) {
                              alert(`测试发送失败: ${err.message || String(err)}`);
                            } finally {
                              setTestInputLoading(false);
                            }
                          };
                          doSubmit();
                        }
                      }}
                    />
                    <label className="test-input-checkbox">
                      <input
                        type="checkbox"
                        checked={testInputWithTts}
                        onChange={(e) => {
                          const val = e.target.checked;
                          setTestInputWithTts(val);
                          localStorage.setItem("testInputWithTts", String(val));
                        }}
                      />
                      播放语音
                    </label>
                    <button
                      className="test-input-submit"
                      disabled={!testInputText.trim() || testInputLoading}
                      onClick={async () => {
                        // Jump to bottom and re-enable auto-scroll
                        userScrolledUpRef.current = false;
                        const el = turnListRef.current;
                        if (el) el.scrollTop = el.scrollHeight;
                        setTestInputLoading(true);
                        try {
                          await testSessionInput(selectedSession.id, selectedSession.device_sn, testInputText.trim(), testInputWithTts);
                          setTestInputText("");
                        } catch (err: any) {
                          alert(`测试发送失败: ${err.message || String(err)}`);
                        } finally {
                          setTestInputLoading(false);
                        }
                      }}
                    >
                      {testInputLoading ? <span className="spinner inline" style={{width: 14, height: 14}}/> : (liveStreaming ? "打断并发送" : "发送测试")}
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">💬</div>
              <p>选择左侧会话查看对话记录</p>
            </div>
          )}
        </main>
        </div>
        </div>

        {/* 右侧：详情面板 */}
        {selectedTurn && (
          <div className="resize-handle" onMouseDown={startResize} />
        )}
        <aside className="detail-panel" style={selectedTurn ? { width: detailWidth, minWidth: detailWidth } : undefined}>
          {selectedTurn ? (
            <>
              <div className="detail-title-row">
                <h3>轮次详情</h3>
                {selectedTurn.trace_id && (
                  <code
                    className="detail-trace-id trace-jump"
                    data-tip={`${selectedTurn.trace_id}（点击跳转日志页按此 Trace 过滤）`}
                    onClick={() => openLogsWith({ traceId: selectedTurn.trace_id })}
                  >
                    {selectedTurn.trace_id}
                  </code>
                )}
              </div>

              <section className="detail-section">
                <h4>📊 链路耗时可视化</h4>
                <LatencyChart turn={selectedTurn} />
              </section>

              <section className="detail-section">
                <h4>ℹ️ 元信息</h4>
                <div className="meta-grid">
                  <div className="meta-intent-row">
                    <label>kind</label>
                    <span>
                      <code data-tip={TURN_KIND_TIPS[selectedTurn.kind] ?? "轮次类别（conversation_turns.kind）"}>
                        {selectedTurn.kind || "-"}
                      </code>
                    </span>
                  </div>
                  <div className="meta-intent-row">
                    <label>说话人</label>
                    <span>
                      {selectedTurn.speaker_id ? (
                        <>
                          {(selectedTurn.speaker_name || speakerNames[selectedTurn.speaker_id]) && (
                            <b className="speaker-detail-name" data-tip="说话时刻的名字快照">
                              {selectedTurn.speaker_name || speakerNames[selectedTurn.speaker_id]}
                            </b>
                          )}
                          <code data-tip="person_id（身份识别服务提供）">{selectedTurn.speaker_id}</code>
                          {selectedTurn.speaker_name &&
                            speakerNames[selectedTurn.speaker_id] &&
                            speakerNames[selectedTurn.speaker_id] !== selectedTurn.speaker_name && (
                            <span className="speaker-renamed" data-tip="花名册里的当前名字与当时不同">
                              现名: {speakerNames[selectedTurn.speaker_id]}
                            </span>
                          )}
                        </>
                      ) : unattributedMulti(selectedTurn.speaker_id, selectedTurn.identity_debug) ? (
                        <span className="speaker-multi">多人</span>
                      ) : (
                        <span className="speaker-unknown">未识别</span>
                      )}
                    </span>
                  </div>
                  {(selectedTurn.kind || "chat") === "chat" && (
                    <div className="meta-intent-row">
                      <label>人工标记</label>
                      <span>
                        <TurnSpeakerLabel
                          turnId={selectedTurn.id}
                          personId={selectedTurn.labeled_speaker_id}
                          personName={selectedTurn.labeled_speaker_name}
                          names={speakerNames}
                          members={rosterMembers}
                          rosterError={rosterError}
                          rosterLoading={rosterLoading}
                          onSaved={applySpeakerLabel}
                        />
                      </span>
                    </div>
                  )}
                  <div className="meta-intent-row">
                    <label>意图</label>
                    <span>
                      {selectedTurn.intent_source === "llm" && selectedTurn.intent_name ? (
                        <>
                          <code data-tip="意图分类结果（LLM 分类器）">
                            分类: {selectedTurn.intent_name}
                          </code>
                          <span className="intent-arrow">›</span>
                          <code>llm</code>
                        </>
                      ) : (
                        <>
                          <code>{selectedTurn.intent_source || "-"}</code>
                          {selectedTurn.intent_name && (
                            <>
                              <span className="intent-arrow">›</span>
                              <code data-tip="原始意图（规则/LLM 分类）">
                                {selectedTurn.intent_name}
                              </code>
                            </>
                          )}
                        </>
                      )}

                      {selectedTurn.command_type && selectedTurn.command_type !== selectedTurn.intent_name && (
                        <>
                          <span className="intent-arrow">›</span>
                          <code data-tip="最终执行指令">{selectedTurn.command_type}</code>
                        </>
                      )}
                    </span>
                  </div>
                  {/* 带图与否以 chat_request.attach_image 为准（LLM 消息构造的唯一开关）；
                      门控 P(vision) 只是判定依据。有图或有门控记录的轮次都显示本行。 */}
                  {(selectedTurn.vision_gate || selectedTurn.image_cos_key) && (
                    <div className="meta-intent-row">
                      <label>视觉门控</label>
                      <span>
                        <code data-tip={selectedTurn.chat_request
                          ? (selectedTurn.chat_request.attach_image !== false
                            ? "本轮 LLM 请求实际携带了摄像头画面（chat_request.attach_image）"
                            : "本轮 LLM 请求实际未带摄像头画面（chat_request.attach_image；门控省图，省图片上传+视觉 prefill）")
                          : "本轮无入参快照（meta 前被打断），是否带图未知"}>
                          {selectedTurn.chat_request
                            ? (selectedTurn.chat_request.attach_image !== false ? "带图" : "省图")
                            : "未知"}
                          {selectedTurn.vision_gate?.p_vision != null && (
                            <span className="bert-conf">
                              P(vision) {(selectedTurn.vision_gate.p_vision * 100).toFixed(1)}%
                              {selectedTurn.vision_gate.threshold != null &&
                                ` ${selectedTurn.vision_gate.decision === "skip" ? "<" : "≥"} 阈值 ${(selectedTurn.vision_gate.threshold * 100).toFixed(0)}%`}
                            </span>
                          )}
                        </code>
                        {selectedTurn.vision_gate?.reason === "error" && (
                          <>
                            <span className="intent-arrow">›</span>
                            <code data-tip={selectedTurn.vision_gate.error || "门控服务异常"}>
                              门控异常(fail-open)
                            </code>
                          </>
                        )}
                        {selectedTurn.intent_source === "rule" &&
                          selectedTurn.chat_request?.attach_image !== false && (
                          <>
                            <span className="intent-arrow">›</span>
                            <code data-tip="本轮命中规则意图，未调用主对话 LLM——即便标记带图，这张图实际没进任何模型">
                              规则意图轮·未调主对话
                            </code>
                          </>
                        )}
                      </span>
                    </div>
                  )}
                </div>
              </section>

              <section className="detail-section">
                <h4>🧠 记忆召回</h4>
                <MemoryRecallPanel recall={selectedTurn.memory_recall} names={speakerNames} />
              </section>

              {selectedTurn.chat_request && (
                <section className="detail-section">
                  <h4>🔁 对话复现</h4>
                  <button
                    className="chat-request-btn replay-btn-primary"
                    onClick={() => {
                      const cr = selectedTurn.chat_request;
                      const replayData = {
                        ...cr,
                        device_sn: selectedSession?.device_sn ?? "",
                        user_id: selectedSession?.user_id ?? "",
                        device_type_id: selectedSession?.device_type_id ?? "2",
                        session_id: selectedSession?.id ?? 0,
                        location: selectedSession?.location ?? null,
                        client_ip: selectedSession?.client_ip ?? null,
                        image_url: cr?.image_url ?? null,
                        turn_id: selectedTurn.id,
                      };
                      setReplayInput(JSON.stringify(replayData, null, 2));
                      setReplayOriginTurn(selectedTurn);
                      setReplayResult(null);
                      setReplayError(null);
                      setReplayOpen(true);
                    }}
                  >
                    📋 查看输入 / 复现
                  </button>
                </section>
              )}

              <section className="detail-section">
                <h4>📎 媒体附件</h4>
                <div className="media-attachments">
                  {selectedTurn.image_cos_key && (
                    <div className="media-item">
                      <div className="media-header">
                        <label>输入图片</label>
                        <a className="media-download" href={`${CONVERSATIONS_API_BASE}/media?key=${encodeURIComponent(selectedTurn.image_cos_key)}&download=true&filename=${encodeURIComponent(`image_${selectedTurn.trace_id}.${selectedTurn.image_cos_key.split('.').pop()}`)}`} download>下载附件</a>
                      </div>
                      <img
                        src={`${CONVERSATIONS_API_BASE}/media?key=${encodeURIComponent(selectedTurn.image_cos_key)}`}
                        alt="Input"
                        className="media-image"
                      />
                    </div>
                  )}
                  {selectedTurn.input_audio_cos_key && (
                    <div className="media-item">
                      <div className="media-header">
                        <label>输入语音</label>
                        <a className="media-download" href={`${CONVERSATIONS_API_BASE}/media?key=${encodeURIComponent(selectedTurn.input_audio_cos_key)}&download=true&filename=${encodeURIComponent(`asr_${selectedTurn.trace_id}.${selectedTurn.input_audio_cos_key.split('.').pop()}`)}`} download>下载附件</a>
                      </div>
                      <audio
                        controls
                        src={`${CONVERSATIONS_API_BASE}/media?key=${encodeURIComponent(selectedTurn.input_audio_cos_key)}`}
                        className="media-audio"
                      />
                    </div>
                  )}
                  {selectedTurn.tts_audio_cos_key && (
                    <div className="media-item">
                      <div className="media-header">
                        <label>TTS 回复语音</label>
                        <a className="media-download" href={`${CONVERSATIONS_API_BASE}/media?key=${encodeURIComponent(selectedTurn.tts_audio_cos_key)}&download=true&filename=${encodeURIComponent(`tts_${selectedTurn.trace_id}.${selectedTurn.tts_audio_cos_key.split('.').pop()}`)}`} download>下载附件</a>
                      </div>
                      <audio
                        controls
                        src={`${CONVERSATIONS_API_BASE}/media?key=${encodeURIComponent(selectedTurn.tts_audio_cos_key)}`}
                        className="media-audio"
                      />
                    </div>
                  )}
                  {!selectedTurn.image_cos_key && !selectedTurn.input_audio_cos_key && !selectedTurn.tts_audio_cos_key && (
                    <div className="empty-media">无媒体文件</div>
                  )}
                </div>
              </section>
            </>
          ) : (
            <div className="empty-state small">
              <p>点击对话查看详情</p>
            </div>
          )}
        </aside>
      </div>

      {replayOpen && (
        <div className="latency-modal-overlay" onClick={() => setReplayOpen(false)}>
          <div className="replay-modal" onClick={e => e.stopPropagation()}>
            <div className="latency-modal-header">
              <h3>🔁 查看输入/复现</h3>
              <button className="latency-modal-close" onClick={() => setReplayOpen(false)}>×</button>
            </div>
            <div className="replay-body">
              <div className="replay-input-panel">
                <label>请求参数 (ChatRequest JSON)</label>
                <textarea
                  className="replay-textarea"
                  value={replayInput}
                  onChange={e => setReplayInput(e.target.value)}
                  spellCheck={false}
                />
                <label
                  className="replay-mod-mode"
                  data-tip="开：主对话套当前生效的 prompt.small_talk 和时间措辞模板（含控制台在线改和设备覆盖），记忆块用落库 prompt_memory，时刻按落库 prompt_time 还原。存量轮没这些字段时，记忆按空、时间按现在现生成。关：原样使用落库的 system_prompt"
                >
                  <input
                    type="checkbox"
                    checked={replayUseLatestPrompt}
                    disabled={replayLoading}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setReplayUseLatestPrompt(val);
                      localStorage.setItem("replayUseLatestPrompt", String(val));
                    }}
                  />
                  使用当前生效的提示词（关闭时用落库的 system_prompt）
                </label>
                {replayUseLatestPrompt && replayLacksPromptParts(replayInput) && (
                  <div className="replay-mod-warn">
                    该轮是存量快照，没有 prompt_memory / prompt_time。重装时记忆为空，时间按现在生成；位置用当前会话的 location。
                  </div>
                )}
                <label
                  className="replay-mod-mode"
                  data-tip="仅在开「最新提示词」时生效。开：时间/日期块用现在的时刻（位置仍用当时会话的 location）。关：还原当时对话的时刻（落库 prompt_time；存量轮没记该字段时只能按现在生成）。不重装提示词时快照原样复现，本选项被忽略"
                >
                  <input
                    type="checkbox"
                    checked={replayUseLatestTime}
                    disabled={replayLoading || !replayUseLatestPrompt}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setReplayUseLatestTime(val);
                      localStorage.setItem("replayUseLatestTime", String(val));
                    }}
                  />
                  时间用当前最新时刻（需开「最新提示词」；关闭时还原当时对话的时间）
                </label>
                <label
                  className="replay-mod-mode"
                  data-tip="开：视觉门控按当前模型/阈值重判本轮带不带图并覆盖快照决策（门控模型更新后回归测试用），上一轮上下文取请求携带的 history，无图轮不评估。关：原样应用快照 attach_image，复现结果与当时一致"
                >
                  <input
                    type="checkbox"
                    checked={replayRecomputeGate}
                    disabled={replayLoading}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setReplayRecomputeGate(val);
                      localStorage.setItem("replayRecomputeGate", String(val));
                    }}
                  />
                  视觉门控用当前模型重算（关闭时原样用快照的带图决策）
                </label>
                <label
                  className="replay-mod-mode"
                  data-tip="开：风控用本次 agent 复现的最新出文送审（审「这次的输出会怎么判」）。关：用当时落库的送审文本，复现当时那次判定。两种模式的【最近对话】都按该轮落库记录重建"
                >
                  <input
                    type="checkbox"
                    checked={replayModUseLatest}
                    disabled={replayLoading}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setReplayModUseLatest(val);
                      localStorage.setItem("replayModUseLatest", String(val));
                    }}
                  />
                  风控用本次复现的最新出文送审（关闭时用当时落库的送审文本）
                </label>
                <button
                  className="replay-run-btn"
                  disabled={replayLoading}
                  onClick={async () => {
                    setReplayLoading(true);
                    setReplayError(null);
                    setReplayResult(null);
                    try {
                      const parsed = JSON.parse(replayInput);
                      const result = await replayTurn({
                        ...parsed,
                        moderation_use_replay_output: replayModUseLatest,
                        use_latest_prompt: replayUseLatestPrompt,
                        use_latest_time: replayUseLatestPrompt && replayUseLatestTime,
                        recompute_vision_gate: replayRecomputeGate,
                      });
                      setReplayResult(result);
                    } catch (e: any) {
                      setReplayError(e.message || String(e));
                    } finally {
                      setReplayLoading(false);
                    }
                  }}
                >
                  {replayLoading ? '复现中...' : '▶ 执行复现'}
                </button>
              </div>
              <div className="replay-result-panel">
                {replayError && <div className="replay-error">❌ {replayError}</div>}
                {replayResult && (
                  <>
                    <div className="replay-meta">
                      <span>意图来源: <b>{replayResult.intent_source || '-'}</b></span>
                      {replayResult.intent_name && <span>意图名: <b>{replayResult.intent_name}</b></span>}
                      {replayResult.command_type && <span>指令: <b>{replayResult.command_type}</b></span>}
                      <span>提示词: <b>{replayResult.used_latest_prompt ? "当前生效" : "落库快照"}</b></span>
                      <span>时间: <b>{replayResult.used_latest_time ? "当前时刻" : "当时时刻"}</b></span>
                      <span>视觉门控: <b>{
                        !replayResult.recomputed_vision_gate ? "快照决策"
                          : replayResult.vision_gate
                            ? `重算·${replayResult.vision_gate.decision === "skip" ? "省图" : "带图"}`
                            : "重算·未评估(无图)"
                      }</b></span>
                    </div>
                    <div className="replay-reply">
                      <label>回复文本（本次 agent 复现）</label>
                      <div className="replay-reply-text">{replayResult.reply_text || '(无文本回复)'}</div>
                    </div>
                    {replayResult.chat_request?.system_prompt && (
                      <details className="replay-mod-payload">
                        <summary>
                          {replayResult.used_latest_prompt
                            ? "实际使用的 system_prompt（当前模板）"
                            : "实际使用的 system_prompt（落库快照）"}
                        </summary>
                        <pre className="replay-mod-user-content">{replayResult.chat_request.system_prompt}</pre>
                      </details>
                    )}
                    {replayResult.moderation && (
                      <ReplayModerationPanel
                        moderation={replayResult.moderation}
                      />
                    )}
                    <section className="detail-section">
                      <h4>📊 链路耗时可视化</h4>
                      <LatencyChart
                        turn={{
                          ...({} as Turn),
                          ...replayResult.timing,
                          // 门控重算轮有真实打点与决策快照, 甘特"视觉门控"行照常渲染
                          vision_gate: replayResult.vision_gate ?? null,
                          t_tts_first_audio: null,
                          t_tts_first_send: null,
                        }}
                        baseline={replayOriginTurn ?? undefined}
                      />
                    </section>
                  </>
                )}
                {!replayResult && !replayError && (
                  <div className="replay-placeholder">修改左侧参数后点击「执行复现」</div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      </>
      ) : activeTab === 'deviceControl' ? (
        <DeviceControl sessions={sessions} />
      ) : activeTab === 'traffic' ? (
        <TrafficMonitor />
      ) : activeTab === 'vision' ? (
        <Suspense fallback={<div style={{ padding: 24, color: "#888" }}>视觉识别模块加载中…</div>}>
          <VisionView />
        </Suspense>
      ) : activeTab === 'videos' ? (
        <VideosView />
      ) : activeTab === 'identityCalls' ? (
        <IdentityCallsView onJumpToConversation={openConversationWithTrace} />
      ) : activeTab === 'apiTest' ? (
        <ApiTestView />
      ) : activeTab === 'config' ? (
        <ConfigView />
      ) : (
        <LogMonitor
          initialFilter={logJumpFilter ?? undefined}
          onInitialFilterConsumed={() => setLogJumpFilter(null)}
          onJumpToConversation={openConversationWithTrace}
        />
      )}
      {/* 身份融合调试弹窗（点轮次卡片的说话人标签打开） */}
      {identityDebugShown && (
        <IdentityDebugDialog
          debug={identityDebugShown.debug}
          conflict={identityDebugShown.conflict}
          suspected={identityDebugShown.suspected}
          names={speakerNames}
          onClose={() => setIdentityDebugShown(null)}
        />
      )}
      {/* 家庭花名册对话框（按设备所属家庭）；关闭时刷新说话人名字映射（可能刚改过名） */}
      {rosterDeviceSn && (
        <RosterDialog
          deviceSn={rosterDeviceSn}
          onClose={() => {
            setRosterDeviceSn(null);
            reloadSpeakerNames();
          }}
        />
      )}
      {/* 记忆查询对话框（按设备所属家庭，只读） */}
      {memoryDeviceSn && (
        <MemoryDialog
          deviceSn={memoryDeviceSn}
          onClose={() => setMemoryDeviceSn(null)}
        />
      )}
      {/* 抽取记录对话框（记忆抽取/应用运行日志；轮次行入口带 traceId 只看该轮所在批次） */}
      {ingestDialog && (
        <MemoryIngestDialog
          deviceSn={ingestDialog.deviceSn}
          sessionId={ingestDialog.sessionId}
          traceId={ingestDialog.traceId}
          onClose={() => setIngestDialog(null)}
        />
      )}
      {/* 注册人脸对话框（触发后流程在后台进行，结果由设备语音播报） */}
      {faceRegDeviceSn && (
        <FaceRegisterDialog
          deviceSn={faceRegDeviceSn}
          onClose={() => setFaceRegDeviceSn(null)}
        />
      )}
      {/* 摄像头拉流控制对话框（状态详情 + 开启/关闭；状态变化回填头部指示灯） */}
      {streamDialogSn && (
        <StreamControlDialog
          deviceSn={streamDialogSn}
          onClose={() => setStreamDialogSn(null)}
          onStatusChange={(d) => {
            if (selectedSession?.device_sn === streamDialogSn) setStreamStatus(d);
          }}
        />
      )}
      {/* 原始音频列表对话框（VAD 前拾音分段，含 VAD 激活区间与对应 query；
          点区间关闭对话框并选中该条对话记录） */}
      {rawAudioDialog && (
        <RawAudioDialog
          sessionId={rawAudioDialog.sessionId}
          deviceSn={rawAudioDialog.deviceSn}
          onClose={() => setRawAudioDialog(null)}
          onSelectTrace={(traceId) => {
            setRawAudioDialog(null);
            selectTurnByTrace(traceId);
          }}
        />
      )}
      {/* Custom Confirm Dialog */}
      {confirmState && (
        <div className="confirm-overlay" onClick={() => handleConfirmClose(false)}>
          <div className="confirm-dialog" onClick={e => e.stopPropagation()}>
            <div className="confirm-icon">🗑</div>
            <p className="confirm-message">{confirmState.message}</p>
            <div className="confirm-actions">
              <button className="confirm-btn cancel" onClick={() => handleConfirmClose(false)}>取消</button>
              <button className="confirm-btn danger" onClick={() => handleConfirmClose(true)}>确认删除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
