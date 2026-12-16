import type { IdentityDebug } from "./api";
import "./IdentityDebugDialog.css";

/* ── 身份识别调试弹窗 ──
 * 点击轮次卡片右上角的说话人标签打开，展示该轮落库的 identity_debug。
 * 带 fusion 的对话轮展示视觉、声纹、融合结论；只有 vision 的主动招呼只展示视觉
 * （数据来源、摄像头是否在线、镜头前有没有人、最像的人与分数、画面里每个人）。
 * 这里只做展示，不再推导。
 */

/** person_id → "名字 (id)"；花名册查不到名字时只显示裸 id */
function personText(pid: string | null, names: Record<string, string>): string {
  if (!pid) return "—";
  const name = names[pid];
  return name ? `${name} (${pid})` : pid;
}

function scoreText(score: number | null | undefined): string {
  return score === null || score === undefined ? "—" : score.toFixed(3);
}

/** 视觉判定档位的中文说明（recognition 归一档；括号内是服务端原始档位） */
function visionJudgeText(recognition: string, status: string | null): string {
  const zh: Record<string, string> = {
    known: "已识别（可直接当作此人）",
    suspected: "疑似（像但没认准，可能认错）",
    unknown: "未识别",
    multi: "多人（看到不止一个人，不能确定是谁）",
  };
  const base = zh[recognition] ?? recognition;
  return status ? `${base}，原始档位 ${status}` : base;
}

/** 视觉数据来源的中文说明 */
const VISION_SOURCE_TEXT: Record<string, string> = {
  person_id: "person_id 服务（视频流实时识别）",
  device_face: "端侧人脸识别（设备随图上传）",
  preassigned: "调用方指定说话人",
};

/** 带偏移的 ISO 时刻 → 本地 MM-DD HH:mm:ss.mmm */
function formatTime(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** 画面里单个人的视觉档位（列表里的短标签） */
const TARGET_RECOGNITION_TEXT: Record<string, string> = {
  known: "已识别",
  suspected: "疑似",
  unknown: "未识别",
};

/** 融合仲裁走向的中文说明 */
const FUSION_KIND_TEXT: Record<string, string> = {
  voice_override: "声纹否决视觉：声音极像另一人，本轮身份改判给声音指向的人（疑似级）",
  conflict_unknown: "冲突归未知：声音较强指向他人但不足以断定，本轮不认定身份",
  voice_doubt: "弱冲突：身份仍归镜头里的人，但这句话的声音存疑（标签带「疑似」，记忆不绑人）",
};

export default function IdentityDebugDialog({ debug, conflict, suspected, names, onClose }: {
  debug: IdentityDebug;
  conflict: boolean;
  suspected: boolean;
  names: Record<string, string>;
  onClose: () => void;
}) {
  const { vision, voice, fusion } = debug;
  const visionOnly = !fusion;
  /* 该字段落库前的老行：调用方指定的轮次只在 status 上有标记 */
  const visionSource = vision.data_source
    ?? (vision.status === "preassigned" ? "preassigned" : "person_id");
  const multi = (vision.target_num ?? 0) > 1;
  /* 画面里每个人的视觉结果；该字段落库前的老轮次没有此键 */
  const targets = vision.targets ?? [];
  /* 画面里认出的人；老轮次没有 targets 时只知道注意力目标 */
  const seenPids = new Set(
    targets.length > 0
      ? targets.flatMap((t) => (t.person_id ? [t.person_id] : []))
      : vision.person_id ? [vision.person_id] : [],
  );
  /* 画面多人时声纹 top-1 就在画面里认出的人中、本轮归了此人 */
  const multiPicked = !!fusion && multi && fusion.source === "voice" && !fusion.conflict_kind
    && !!fusion.person_id && seenPids.has(fusion.person_id);
  /* 单人画面里声纹 top-1 与视觉识别的人不同时，"镜头者自己的声纹分"才有意义（后端
   * 也只在这种仲裁场景计算它，其余为 null——null 显示为"未计算"，与 0 分区分） */
  const visionVoiceDiffer = !!voice && !multi
    && vision.person_id && voice.top_person_id && vision.person_id !== voice.top_person_id;
  /* 全家每个有声纹模板的成员的相似分，按分降序（后端已排序，这里再排一次不依赖
   * JSON 键序）；该字段落库前的老轮次没有此键，列表不显示 */
  const scoreRows = Object.entries(voice?.scores ?? {}).sort((a, b) => b[1] - a[1]);

  return (
    <div className="identity-debug-overlay" onClick={onClose}>
      <div className="identity-debug-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="identity-debug-header">
          <h3>{visionOnly ? "👁 本轮视觉识别" : "🪪 本轮身份融合过程"}</h3>
          <div className="identity-debug-flags">
            {conflict && <span className="flag conflict">冲突</span>}
            {suspected && <span className="flag suspected">疑似</span>}
          </div>
          <button className="identity-debug-close" onClick={onClose}>×</button>
        </div>
        <div className="identity-debug-body">

          <section>
            <h4>{visionOnly ? "👁 视觉识别" : "👁 视觉（摄像头识别，融合前）"}</h4>
            <div className="kv">
              <label>数据来源</label>
              <span>{VISION_SOURCE_TEXT[visionSource] ?? visionSource}</span>
            </div>
            {vision.captured_at && (
              <div className="kv"><label>采集时间</label><span>{formatTime(vision.captured_at)}</span></div>
            )}
            {visionOnly && typeof vision.camera_online === "boolean" && (
              <div className="kv"><label>摄像头</label><span>{vision.camera_online ? "在线" : "离线"}</span></div>
            )}
            {visionOnly && typeof vision.has_target === "boolean" && (
              <div className="kv"><label>镜头前有人</label><span>{vision.has_target ? "有" : "没有"}</span></div>
            )}
            <div className="kv"><label>最像的人</label><span>{personText(vision.person_id, names)}</span></div>
            <div className="kv"><label>融合匹配分</label><span>{scoreText(vision.fused_score)}</span></div>
            <div className="kv"><label>判定</label><span>{visionJudgeText(vision.recognition, vision.status)}</span></div>
            <div className="kv"><label>画面人数</label><span>{vision.target_num ?? "—"}</span></div>
            {targets.length > 1 && (
              <div className="kv score-list">
                <label>画面里的人</label>
                <ul>
                  {targets.map((t) => (
                    <li key={t.track_id}
                        title={`${visionJudgeText(t.recognition, t.status)}，轨迹 ${t.track_id}`}>
                      <span className="who">
                        {t.person_id ? personText(t.person_id, names) : "未认出"}
                        <em>{TARGET_RECOGNITION_TEXT[t.recognition] ?? t.recognition}</em>
                        {t.track_id === vision.track_id && <em>注意力目标</em>}
                      </span>
                      <i className="bar"><b style={{ width: `${Math.max(0, Math.min(1, t.fused_score ?? 0)) * 100}%` }} /></i>
                      <span className="score">{scoreText(t.fused_score)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {vision.raw && (
              <details className="raw-data">
                <summary>原始数据</summary>
                <pre>{JSON.stringify(vision.raw, null, 2)}</pre>
              </details>
            )}
          </section>

          {voice && (
          <section>
            <h4>🎙 声纹（本轮说话人声音比对）</h4>
            <div className="kv"><label>最像的人</label><span>{personText(voice.top_person_id, names)}</span></div>
            <div className="kv"><label>相似分</label><span>{scoreText(voice.top_score)}</span></div>
            <div className="kv">
              <label>判定</label>
              <span>
                {voice.confidence
                  ? `${voice.confidence === "high"
                      ? "high（可信：视觉判陌生人时直接采纳，其余情形作疑似级兜底）"
                      : "low（弱证据：仅视觉判陌生人时以疑似级采纳）"}`
                  : "无结论（未过阈值/声音太短/声纹库为空）"}
              </span>
            </div>
            <div className="kv"><label>净语音时长</label><span>{voice.net_speech_sec.toFixed(1)}s</span></div>
            {scoreRows.length > 0 && (
              <div className="kv score-list">
                <label>全员相似分</label>
                <ul>
                  {scoreRows.map(([pid, s]) => (
                    <li key={pid} className={pid === voice.top_person_id ? "top" : ""}>
                      <span className="who">
                        {personText(pid, names)}
                        {seenPids.has(pid) && <em>在画面里</em>}
                      </span>
                      <i className="bar"><b style={{ width: `${Math.max(0, Math.min(1, s)) * 100}%` }} /></i>
                      <span className="score">{s.toFixed(3)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {visionVoiceDiffer && (
              <div className="kv">
                <label>镜头者声纹分</label>
                <span data-tip="声音最像的不是镜头里的人时，额外算镜头者本人的声纹分做仲裁依据">
                  {debug.vision_person_voice_score === null ? "未计算" : scoreText(debug.vision_person_voice_score)}
                </span>
              </div>
            )}
          </section>
          )}

          {fusion && (
          <section>
            <h4>⚖️ 融合结论（本轮最终采用）</h4>
            <div className="kv"><label>采用身份</label><span>{personText(fusion.person_id, names)}</span></div>
            <div className="kv"><label>置信档</label><span>{visionJudgeText(fusion.recognition, null)}</span></div>
            <div className="kv">
              <label>依据</label>
              <span>{fusion.source === "vision" ? "视觉" : fusion.source === "voice" ? "声纹" : "—"}</span>
            </div>
            {fusion.conflict_kind && (
              <div className="kv"><label>仲裁走向</label><span>{FUSION_KIND_TEXT[fusion.conflict_kind] ?? fusion.conflict_kind}</span></div>
            )}
            {multiPicked && (
              <div className="kv">
                <label>多人判定</label>
                <span>画面里不止一人，声音最像的人就在画面里，本轮归此人（置信档取画面里此人的视觉档位，声纹到否决线为已识别）</span>
              </div>
            )}
            {fusion.conflict_kind && vision.person_id && vision.person_id !== fusion.person_id && (
              <div className="kv"><label>仲裁前视觉看到</label><span>{personText(vision.person_id, names)}</span></div>
            )}
          </section>
          )}

        </div>
      </div>
    </div>
  );
}
