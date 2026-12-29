import { extension_settings, getContext } from "../../../extensions.js";
import { POPUP_TYPE, callGenericPopup } from "../../../popup.js";
import {
  saveSettingsDebounced,
  characters,
  this_chid,
  getCharacters,
  selectCharacterById,
  getRequestHeaders,
  getThumbnailUrl,
  default_user_avatar,
  chat,
  saveChatConditional,
  reloadCurrentChat,
  messageFormatting,
} from "../../../../script.js";
import { initPersona, getUserAvatars, setUserAvatar } from "../../../personas.js";
import { loadWorldInfo } from "../../../world-info.js";
import { getTokenCountAsync } from "../../../tokenizers.js";

const MODULE_NAME = "character_sommelier";

const DEFAULT_SETTINGS = {
  showInWandMenu: true,
  profileId: "",
  spoilerFree: true,
  autoTranslate: true,
};

const STORAGE_KEY = "csom_saved_v1";
let isModalOpen = false;
let liveUI = null;
const somCacheByChid = new Map();

function getCharKey(chid) {
  return characters[chid]?.avatar || String(chid);
}

function loadSavedStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveCharState(chid) {
  try {
    const cState = somCacheByChid.get(chid);
    if (!cState) return;
    const key = getCharKey(chid);
    const store = loadSavedStore();
    store[key] = {
      xrayText: cState.xrayText || "",
      remixInstruction: cState.remixInstruction || "",
      pendingRemix: cState.pendingRemix || null,
      remixSummary: cState.remixSummary || "",
      remixKo: cState.remixKo || "",
      personaHint: cState.personaHint || "",
      personas: Array.isArray(cState.personas) ? cState.personas : [],
      fieldTranslated: cState.fieldTranslated || {},
      grTranslated: cState.grTranslated || {},
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch {
      // If quota exceeded, drop oldest entries and retry once
      const keys = Object.keys(store).filter((k) => k !== key);
      while (keys.length > 0) {
        delete store[keys.shift()];
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
          break;
        } catch {
          // keep trimming
        }
      }
    }
  } catch {
    // ignore storage quota errors
  }
}

function clearSavedCharState(chid) {
  somCacheByChid.delete(chid);
  try {
    const store = loadSavedStore();
    delete store[getCharKey(chid)];
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch {
      // If quota exceeded, drop oldest entries and retry once
      const keys = Object.keys(store).filter((k) => k !== key);
      while (keys.length > 0) {
        delete store[keys.shift()];
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
          break;
        } catch {
          // keep trimming
        }
      }
    }
  } catch {
    // ignore
  }
}

function getCharState(chid) {
  if (!somCacheByChid.has(chid)) {
    const saved = loadSavedStore()[getCharKey(chid)] || {};
    somCacheByChid.set(chid, {
      xrayText: saved.xrayText || "",
      xrayRunning: false,
      remixInstruction: saved.remixInstruction || "",
      remixRunning: false,
      pendingRemix: saved.pendingRemix || null,
      remixSummary: saved.remixSummary || "",
      remixKo: saved.remixKo || "",
      personaHint: saved.personaHint || "",
      personaRunning: false,
      personas: Array.isArray(saved.personas) ? saved.personas : [],
      fieldTranslated: saved.fieldTranslated || {},
      grTranslated: saved.grTranslated || {},
    });
  }
  return somCacheByChid.get(chid);
}

function playDoneChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [523.25, 659.25];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.08, now + i * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.3);
    });
    setTimeout(() => ctx.close?.().catch(() => {}), 800);
  } catch {
    // ignore audio block
  }
}

function notifySommelierDone(label, chid, tab) {
  if (isModalOpen && liveUI?.chid === chid) return;
  playDoneChime();
  const charName = characters[chid]?.name || "캐릭터";
  toastr.success(
    `${charName} · ${label} 완료! (여기를 눌러 결과 보기)`,
    "🍷 캐릭터 소믈리에",
    {
      timeOut: 9000,
      onclick: () => openSommelierModal(chid, tab),
    }
  );
}

function getSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  const s = extension_settings[MODULE_NAME];
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (s[k] === undefined) s[k] = v;
  }
  return s;
}

function saveSettings() {
  saveSettingsDebounced();
}

function getExtensionFolderName() {
  try {
    const url = new URL(import.meta.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const idx = parts.lastIndexOf("third-party");
    if (idx !== -1 && parts[idx + 1]) {
      return decodeURIComponent(parts[idx + 1]);
    }
    if (parts.length >= 2) {
      return decodeURIComponent(parts[parts.length - 2]);
    }
  } catch (err) {
    console.warn(`[${MODULE_NAME}] 폴더명 추론 실패:`, err);
  }
  return "st-character-sommelier";
}

function getProfileOptions() {
  const ctx = getContext();
  const cm = ctx?.extensionSettings?.connectionManager;
  const profiles = Array.isArray(cm?.profiles) ? cm.profiles : [];
  return profiles.map((p) => ({
    id: p.id,
    name: p.name || p.id,
    selected: p.id === cm?.selectedProfile,
  }));
}

function resolveProfileId() {
  const s = getSettings();
  const profiles = getProfileOptions();
  if (s.profileId && profiles.some((p) => p.id === s.profileId)) {
    return s.profileId;
  }
  const active = profiles.find((p) => p.selected);
  return active ? active.id : profiles[0]?.id || "";
}

function populateProfileSelect(selectEl) {
  if (!selectEl) return;
  const s = getSettings();
  const profiles = getProfileOptions();
  selectEl.innerHTML = "";
  if (profiles.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "연결 프로필 없음";
    selectEl.appendChild(opt);
    return;
  }
  const activeOpt = document.createElement("option");
  activeOpt.value = "";
  const activeProfile = profiles.find((p) => p.selected);
  activeOpt.textContent = activeProfile
    ? `현재 프로필 (${activeProfile.name})`
    : "현재 프로필 사용";
  selectEl.appendChild(activeOpt);

  for (const p of profiles) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    if (s.profileId === p.id) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

function getCurrentCharacter() {
  const chid = Number(this_chid);
  if (!Number.isInteger(chid) || chid < 0 || !characters[chid]) {
    return null;
  }
  return { chid, char: characters[chid] };
}

function extractStreamDelta(chunk) {
  if (!chunk) return "";
  if (typeof chunk === "string") return chunk;
  return (
    chunk?.choices?.[0]?.delta?.content ??
    chunk?.choices?.[0]?.message?.content ??
    chunk?.delta?.text ??
    chunk?.content ??
    chunk?.text ??
    ""
  );
}

function extractCompleteText(res) {
  if (!res) return "";
  if (typeof res === "string") return res;
  return (
    res?.content ??
    res?.choices?.[0]?.message?.content ??
    res?.text ??
    ""
  );
}

async function callAI(systemPrompt, userPrompt, { onDelta, temperature = 0.35, maxTokens = 4096, signal, _retriedTokens = false } = {}) {
  const ctx = getContext();
  const svc = ctx?.ConnectionManagerRequestService;
  if (!svc || typeof svc.sendRequest !== "function") {
    throw new Error("ConnectionManagerRequestService를 찾을 수 없습니다. 실리태번 버전을 확인해 주세요.");
  }
  const profileId = resolveProfileId();
  if (!profileId) {
    throw new Error("사용할 AI 연결 프로필이 없습니다. 프로필을 먼저 만들어 주세요.");
  }

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  // Try streaming if callback provided
  if (typeof onDelta === "function") {
    try {
      const streamRes = await svc.sendRequest(
        profileId,
        messages,
        maxTokens,
        { stream: true, signal, extractData: true, includePreset: false, includeInstruct: false },
        { temperature, stream: true }
      );

      if (streamRes && typeof streamRes[Symbol.asyncIterator] === "function") {
        let full = "";
        for await (const chunk of streamRes) {
          if (signal?.aborted) break;
          const delta = extractStreamDelta(chunk);
          if (delta) {
            full += delta;
            onDelta(full, delta);
          }
        }
        if (signal?.aborted) {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        if (full.trim()) return full.trim();
      } else {
        const direct = extractCompleteText(streamRes);
        if (direct.trim()) {
          onDelta(direct.trim(), direct.trim());
          return direct.trim();
        }
      }
    } catch (streamErr) {
      if (signal?.aborted || streamErr?.name === "AbortError") throw streamErr;
      console.warn(`[${MODULE_NAME}] 스트리밍 실패, 일반 요청으로 전환:`, streamErr);
    }
  }

  if (signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  let res;
  try {
    res = await svc.sendRequest(
      profileId,
      messages,
      maxTokens,
      { stream: false, signal, extractData: true, includePreset: false, includeInstruct: false },
      { temperature, stream: false }
    );
  } catch (err) {
    const msg = String(err?.message || err || "").toLowerCase();
    const isTokenLimitOrCreditErr =
      msg.includes("402") ||
      msg.includes("afford") ||
      msg.includes("credit") ||
      msg.includes("max_tokens") ||
      msg.includes("maximum") ||
      msg.includes("token limit");
    if (isTokenLimitOrCreditErr && maxTokens > 2048 && !_retriedTokens && !signal?.aborted) {
      const reducedTokens = Math.max(2048, Math.floor(maxTokens / 2));
      console.warn(`[${MODULE_NAME}] 토큰/크레딧 제한 감지 (maxTokens=${maxTokens}). ${reducedTokens}로 1회 자동 재시도합니다.`);
      return callAI(systemPrompt, userPrompt, {
        onDelta,
        temperature,
        maxTokens: reducedTokens,
        signal,
        _retriedTokens: true,
      });
    }
    throw err;
  }
  const text = extractCompleteText(res).trim();
  if (!text) {
    throw new Error("AI가 빈 응답을 반환했습니다.");
  }
  if (typeof onDelta === "function") {
    onDelta(text, text);
  }
  return text;
}

function renderMarkdownHtml(el, text) {
  if (!el) return;
  try {
    el.innerHTML =
      typeof messageFormatting === "function"
        ? messageFormatting(text, "", false, false, null)
        : escapeHtml(text).replace(/\n/g, "<br>");
  } catch {
    el.textContent = text;
  }
}

function splitTextForTranslation(text, maxChunkChars = 2200) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChunkChars) return [trimmed];

  const chunks = [];
  let current = "";

  const pushPiece = (piece, sep) => {
    if (!piece) return;
    if (!current) {
      current = piece;
    } else if (current.length + sep.length + piece.length <= maxChunkChars) {
      current += sep + piece;
    } else {
      chunks.push(current);
      current = piece;
    }
  };

  for (const para of trimmed.split(/\n{2,}/)) {
    if (para.length <= maxChunkChars) {
      pushPiece(para, "\n\n");
      continue;
    }
    for (const line of para.split("\n")) {
      if (line.length <= maxChunkChars) {
        pushPiece(line, "\n");
        continue;
      }
      if (current) {
        chunks.push(current);
        current = "";
      }
      for (let i = 0; i < line.length; i += maxChunkChars) {
        chunks.push(line.slice(i, i + maxChunkChars));
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function translateToKorean(text) {
  const sys =
    "You are a natural Korean literary translator for character cards and roleplay openings.\nTranslate the English text into smooth, natural Korean while keeping formatting, line breaks, and {{char}}/{{user}} placeholders intact.\nTranslate the entire provided text completely without skipping or truncating any part.\nCRITICAL: Output ONLY the Korean translation. NEVER include, repeat, or echo the original English sentences or paragraphs.";
  const chunks = splitTextForTranslation(text, 2200);
  if (chunks.length === 0) return "";
  if (chunks.length === 1) {
    return callAI(sys, chunks[0], { temperature: 0.2, maxTokens: 8192 });
  }
  const results = [];
  for (const chunk of chunks) {
    results.push(await callAI(sys, chunk, { temperature: 0.2, maxTokens: 8192 }));
  }
  return results.join("\n\n");
}

function extractJsonObject(raw) {
  if (!raw) return null;
  let cleaned = raw.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  const firstBrace = cleaned.indexOf("{");
  const firstBracket = cleaned.indexOf("[");
  let start = -1;
  let end = -1;
  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
    start = firstBrace;
    end = cleaned.lastIndexOf("}");
  } else if (firstBracket !== -1) {
    start = firstBracket;
    end = cleaned.lastIndexOf("]");
  }
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function collectLorebookSummary(char) {
  const entries = [];
  const embedded = char?.data?.character_book?.entries;
  if (Array.isArray(embedded)) {
    for (const e of embedded) {
      if (e?.enabled === false) continue;
      if (e?.content) entries.push(`[${(e.keys || []).join(", ")}] ${e.content}`);
    }
  }
  const worldName = char?.data?.extensions?.world;
  if (worldName && typeof loadWorldInfo === "function") {
    try {
      const wi = await loadWorldInfo(worldName);
      if (wi?.entries && typeof wi.entries === "object") {
        for (const e of Object.values(wi.entries)) {
          if (e?.disable) continue;
          if (e?.content) entries.push(`[${(e.key || []).join(", ")}] ${e.content}`);
        }
      }
    } catch (err) {
      console.warn(`[${MODULE_NAME}] 로어북 로드 실패:`, err);
    }
  }
  if (entries.length === 0) return "";
  return entries.join("\n").slice(0, 3500);
}

async function computeTokenEstimate(char) {
  const combined = [
    char?.description || "",
    char?.personality || "",
    char?.scenario || "",
    char?.first_mes || "",
  ].join("\n");
  try {
    if (typeof getTokenCountAsync === "function") {
      return await getTokenCountAsync(combined);
    }
  } catch {
    // fallback below
  }
  return Math.round(combined.length / 4);
}

function getCharacterFieldsText(char) {
  const desc = char?.description || char?.data?.description || "";
  const pers = char?.personality || char?.data?.personality || "";
  const scen = char?.scenario || char?.data?.scenario || "";
  const first = char?.first_mes || char?.data?.first_mes || "";
  return { desc, pers, scen, first };
}

async function mergeCharacterAttributes(avatar, fields) {
  const payload = {
    avatar,
    description: fields.description,
    personality: fields.personality,
    scenario: fields.scenario,
    first_mes: fields.first_mes,
    data: {
      description: fields.description,
      personality: fields.personality,
      scenario: fields.scenario,
      first_mes: fields.first_mes,
    },
  };
  const res = await fetch("/api/characters/merge-attributes", {
    method: "POST",
    headers: getRequestHeaders(),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`캐릭터 저장 실패 (${res.status})`);
  }
}

async function duplicateAndSaveCharacter(sourceAvatar, fields) {
  const dupRes = await fetch("/api/characters/duplicate", {
    method: "POST",
    headers: getRequestHeaders(),
    body: JSON.stringify({ avatar_url: sourceAvatar }),
  });
  if (!dupRes.ok) {
    throw new Error(`캐릭터 복제 실패 (${dupRes.status})`);
  }
  const dupData = await dupRes.json();
  const newAvatar = dupData?.path;
  if (!newAvatar) {
    throw new Error("복제된 캐릭터 경로를 받지 못했습니다.");
  }

  await mergeCharacterAttributes(newAvatar, fields);
  await getCharacters();
  const newIndex = characters.findIndex((c) => c?.avatar === newAvatar);
  if (newIndex !== -1) {
    await selectCharacterById(newIndex);
  }
  return newAvatar;
}

async function createPersonaFromRecommendation(nameEn, descEn, titleKo, applyNow) {
  const cleanAscii = nameEn.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24) || "persona";
  const avatarId = `${Date.now()}-${cleanAscii}.png`;

  const fetchResult = await fetch(default_user_avatar);
  const blob = await fetchResult.blob();
  const file = new File([blob], "avatar.png", { type: "image/png" });
  const formData = new FormData();
  formData.append("avatar", file);
  formData.append("overwrite_name", avatarId);

  const uploadRes = await fetch("/api/avatars/upload", {
    method: "POST",
    headers: getRequestHeaders({ omitContentType: true }),
    cache: "no-cache",
    body: formData,
  });
  if (!uploadRes.ok) {
    throw new Error(`페르소나 아바타 생성 실패 (${uploadRes.status})`);
  }
  const uploadData = await uploadRes.json();
  const finalAvatarId = uploadData?.path || avatarId;

  await getUserAvatars(true, finalAvatarId);
  await initPersona(finalAvatarId, nameEn, descEn, titleKo || "");

  if (applyNow) {
    await setUserAvatar(finalAvatarId, { toastPersonaNameChange: true });
  }
  return finalAvatarId;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function showLargeTextPopup(title, text) {
  const box = document.createElement("div");
  box.style.cssText =
    "text-align:left; white-space:pre-wrap; word-break:break-word; font-size:14px; line-height:1.7; padding:6px 2px;";
  box.textContent = text || "(비어 있음)";
  await callGenericPopup(box, POPUP_TYPE.TEXT, title, {
    wide: true,
    large: true,
    allowVerticalScrolling: true,
    okButton: "닫기",
  });
}

async function openSommelierModal(initialChid = null, initialTab = null) {
  if (isModalOpen) return;
  if (!Array.isArray(characters) || characters.length === 0) {
    toastr.info("등록된 캐릭터가 없습니다! 먼저 캐릭터를 추가해 주세요.");
    return;
  }

  isModalOpen = true;
  try {
    const s = getSettings();
    let selectedChid =
      initialChid !== null && characters[Number(initialChid)]
        ? Number(initialChid)
        : Number.isInteger(Number(this_chid)) && Number(this_chid) >= 0 && characters[Number(this_chid)]
        ? Number(this_chid)
        : 0;

    const wrapper = document.createElement("div");
    wrapper.className = "csom_modal";
    wrapper.innerHTML = `
      <div class="csom_modal_header">
        <div class="csom_char_badge" style="flex:1 1 260px;">
          <img id="csom_header_avatar" class="csom_char_avatar" src="" alt="" />
          <div class="csom_char_meta" style="flex:1; min-width:0;">
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <select id="csom_char_select" class="text_pole" style="margin:0; flex:1 1 160px; max-width:280px; font-weight:700;"></select>
              <button id="csom_switch_char_btn" type="button" class="menu_button csom_mini_btn" title="이 캐릭터 채팅방으로 이동">💬 채팅 열기</button>
              <button id="csom_clear_all_btn" type="button" class="menu_button csom_mini_btn" title="이 캐릭터에 저장된 소믈리에 기록 비우기">🗑️ 기록 비우기</button>
            </div>
            <div class="csom_char_sub" style="margin-top:4px;">
              <span id="csom_token_badge">토큰 계산 중...</span>
              <span id="csom_lore_badge">· 로어북: 없음</span>
              <span id="csom_greet_badge">· 그리팅 0개</span>
            </div>
          </div>
        </div>
        <div class="csom_profile_bar" style="width:100%;">
          <label class="csom_row" style="gap:6px;" title="감별·개조·페르소나·그리팅 결과를 자동으로 한국어 번역합니다">
            <input id="csom_auto_translate" type="checkbox" class="csom_switch" ${s.autoTranslate ? "checked" : ""} />
            <span class="csom_label" style="font-size:12px;">🌐 자동 번역</span>
          </label>
          <select id="csom_modal_profile" class="text_pole" style="flex:1 1 130px; min-width:0;"></select>
          <button id="csom_fullscreen_btn" type="button" class="menu_button csom_mini_btn csom_primary_btn" title="창 크게 보기 / 원래 크기">⛶ 크게 보기</button>
        </div>
      </div>
      <div id="csom_auto_tr_hint" style="font-size:11.5px; opacity:0.8; padding:0 2px; line-height:1.45;">
        💡 <b>자동 번역 ON:</b> 감별·개조·페르소나를 돌릴 때 뒤에서 원문·그리팅까지 미리 번역해 대기시간을 줄여줍니다.<br>
        ⏳ <b>돌리는 중에 팝업을 닫고 채팅하셔도 뒤에서 계속 진행돼요!</b> 완료되면 알림음+토스트를 띄워드리고, 결과는 캐릭터별로 자동 저장됩니다.
      </div>
      <div id="csom_dynamic_body" style="display:flex; flex-direction:column; gap:12px;"></div>
    `;

    // Populate character dropdown (sorted alphabetically, keeping original chid)
    const charSelect = wrapper.querySelector("#csom_char_select");
    const sortedChars = characters
      .map((c, idx) => ({ c, idx }))
      .filter((x) => x.c && x.c.name)
      .sort((a, b) => a.c.name.localeCompare(b.c.name, "ko"));
    for (const { c, idx } of sortedChars) {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `🍷 ${c.name}`;
      if (idx === selectedChid) opt.selected = true;
      charSelect.appendChild(opt);
    }

    const switchCharBtn = wrapper.querySelector("#csom_switch_char_btn");
    switchCharBtn.addEventListener("click", async () => {
      await selectCharacterById(selectedChid);
      toastr.success(`'${characters[selectedChid]?.name}' 채팅방으로 이동했어요!`);
    });

    // Profile select & auto-translate sync
    const autoTrChk = wrapper.querySelector("#csom_auto_translate");
    const autoTrHint = wrapper.querySelector("#csom_auto_tr_hint");
    const syncAutoTrHint = () => {
      if (autoTrHint) {
        const bgLine = "<br>⏳ <b>돌리는 중에 팝업을 닫고 채팅하셔도 뒤에서 계속 진행돼요!</b> 완료되면 알림음+토스트를 띄워드리고, 결과는 캐릭터별로 자동 저장됩니다.";
        autoTrHint.innerHTML = s.autoTranslate
          ? `💡 <b>자동 번역 ON:</b> 감별·개조·페르소나를 돌릴 때 뒤에서 원문·그리팅까지 미리 번역해 대기시간을 줄여줍니다.${bgLine}`
          : `💡 <b>자동 번역 OFF:</b> 필요한 항목만 🌐 번역 버튼을 눌러 토큰을 아낄 수 있어요.${bgLine}`;
      }
    };
    syncAutoTrHint();
    autoTrChk.addEventListener("change", () => {
      s.autoTranslate = autoTrChk.checked;
      saveSettings();
      syncAutoTrHint();
    });
    const fullscreenBtn = wrapper.querySelector("#csom_fullscreen_btn");
    fullscreenBtn.addEventListener("click", () => {
      const popupEl = wrapper.closest(".popup, dialog");
      if (!popupEl) return;
      const isFull = popupEl.classList.toggle("csom_fullscreen");
      fullscreenBtn.textContent = isFull ? "🗗 원래 크기" : "⛶ 크게 보기";
    });

    const modalProfile = wrapper.querySelector("#csom_modal_profile");
    populateProfileSelect(modalProfile);
    modalProfile.addEventListener("change", () => {
      s.profileId = modalProfile.value;
      saveSettings();
      const drawerSel = document.getElementById("csom_profile");
      if (drawerSel) drawerSel.value = s.profileId;
    });

    const dynamicBody = wrapper.querySelector("#csom_dynamic_body");

    const renderCharacterContent = (chid, forceTab = null) => {
      selectedChid = chid;
      const char = characters[chid];
      if (!char) return;
      const cState = getCharState(chid);

      const fields = getCharacterFieldsText(char);
      const greetings = [
        fields.first,
        ...(Array.isArray(char?.data?.alternate_greetings) ? char.data.alternate_greetings : []),
      ].filter((g) => typeof g === "string" && g.trim().length > 0);

      const avatarSrc = getThumbnailUrl("avatar", char.avatar);
      const worldName =
        char?.data?.extensions?.world || (char?.data?.character_book ? "내장 로어북" : "없음");

      wrapper.querySelector("#csom_header_avatar").src = avatarSrc;
      wrapper.querySelector("#csom_token_badge").textContent = "토큰 계산 중...";
      wrapper.querySelector("#csom_lore_badge").textContent = `· 로어북: ${worldName}`;
      wrapper.querySelector("#csom_greet_badge").textContent = `· 그리팅 ${greetings.length}개`;
      switchCharBtn.style.display = chid === Number(this_chid) ? "none" : "inline-flex";

      computeTokenEstimate(char).then((cnt) => {
        if (selectedChid !== chid) return;
        const badge = wrapper.querySelector("#csom_token_badge");
        if (badge) {
          const weight = cnt >= 3000 ? "무거움" : cnt >= 1500 ? "보통" : "가벼움";
          badge.textContent = `약 ${cnt.toLocaleString()} 토큰 (${weight})`;
        }
      });

      dynamicBody.innerHTML = `
      <div class="csom_tabs">
        <button type="button" class="csom_tab_btn active" data-tab="xray">🔍 X-레이 감별</button>
        <button type="button" class="csom_tab_btn" data-tab="remix">🛠️ 캐시트 개조</button>
        <button type="button" class="csom_tab_btn" data-tab="persona">🪪 페르소나</button>
        <button type="button" class="csom_tab_btn" data-tab="greetings">📖 그리팅 (${greetings.length})</button>
      </div>

      <!-- TAB 1: X-RAY -->
      <div class="csom_panel active" data-panel="xray">
        <div class="csom_box">
          <div class="csom_row">
            <label class="csom_row" style="gap:8px;">
              <input id="csom_spoiler_free" type="checkbox" class="csom_switch" ${s.spoilerFree ? "checked" : ""} />
              <span class="csom_label">🙈 스포일러 빼고 보기</span>
            </label>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button id="csom_clear_xray" type="button" class="menu_button csom_mini_btn" title="감별 결과 지우기">🗑️</button>
              <button id="csom_run_xray" type="button" class="menu_button csom_primary_btn">🍷 감별 시작</button>
            </div>
          </div>
          <div id="csom_xray_out" class="csom_output">버튼을 누르면 영어 설정집을 읽고 한눈에 한국어로 시음평을 뽑아드려요.</div>
        </div>

        <details class="csom_box">
          <summary class="csom_label" style="cursor:pointer;">📄 원문 뜯어보기 & 개별 번역</summary>
          <div style="display:flex; flex-direction:column; gap:10px; margin-top:8px;">
            ${[
              { key: "desc", title: "성격·설정 (Description)", text: fields.desc },
              { key: "pers", title: "성격 요약 (Personality)", text: fields.pers },
              { key: "scen", title: "시나리오 (Scenario)", text: fields.scen },
            ]
              .map(
                (item) => `
                <div class="csom_item_card">
                  <div class="csom_item_head">
                    <span class="csom_item_title">${item.title}</span>
                    <div style="display:flex; gap:6px; flex-wrap:wrap;">
                      <button type="button" class="menu_button csom_mini_btn csom_zoom_field_btn" data-key="${item.key}" data-title="${item.title}">🔍 크게 보기</button>
                      <button type="button" class="menu_button csom_mini_btn csom_tr_field_btn" data-key="${item.key}">🌐 번역</button>
                    </div>
                  </div>
                  <div id="csom_field_${item.key}" class="csom_pre">${escapeHtml(item.text || "(비어 있음)")}</div>
                </div>`
              )
              .join("")}
          </div>
        </details>
      </div>

      <!-- TAB 2: REMIX -->
      <div class="csom_panel" data-panel="remix">
        <div class="csom_box">
          <div class="csom_label">빠른 원클릭 요청 (누르면 켜지고, 다시 누르면 취소됩니다)</div>
          <div class="csom_chips">
            <button type="button" class="csom_chip" data-preset="유저({{user}})와 캐릭터({{char}})의 기존 구면/연인/적대 관계를 지우고, 오늘 처음 만나는 완전 초면 상태로 수정해 줘.">🤝 첫 만남으로 리셋</button>
            <button type="button" class="csom_chip" data-preset="캐릭터 시트에 적힌 유저({{user}})의 외모·성별·직업·나이 강제 설정을 모두 지워서 어떤 페르소나를 써도 자연스럽게 바꿔줘.">🧹 유저 설정 비우기</button>
            <button type="button" class="csom_chip" data-preset="유저({{user}})와 캐릭터({{char}})의 관계를 서로 싫어하고 날을 세우며 티격태격 부딪히는 혐관(적대·라이벌) 관계로 수정해 줘.">💢 혐관으로 바꾸기</button>
            <button type="button" class="csom_chip" data-preset="캐릭터({{char}})가 유저({{user}})에게 지나치게 강압적이거나 적대적인 부분을 조금 부드럽고 여지 있는 태도로 순화해 줘.">🕊️ 강압·적대 순화</button>
          </div>
          <textarea id="csom_remix_prompt" class="text_pole csom_textarea" placeholder="캐시트에서 고치고 싶은 부분을 한국어로 편하게 적어주세요! (성격·말투·직업·세계관·유저와의 관계 등 무엇이든 OK)"></textarea>
          <div class="csom_row">
            <label class="csom_row" style="gap:8px;">
              <input id="csom_remix_firstmes" type="checkbox" class="csom_switch" checked />
              <span class="csom_label">첫 인사말(그리팅)도 같이 맞추기</span>
            </label>
            <button id="csom_run_remix" type="button" class="menu_button csom_primary_btn">✨ 개조 미리보기</button>
          </div>
          <div id="csom_remix_status" class="csom_status"></div>
        </div>

        <div id="csom_remix_result_box" class="csom_box" style="display:none;">
          <div class="csom_item_head">
            <span class="csom_label">수정 결과 요약</span>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button id="csom_clear_remix" type="button" class="menu_button csom_mini_btn" title="개조 결과 지우기">🗑️</button>
              <button id="csom_remix_tr_btn" type="button" class="menu_button csom_mini_btn">🌐 수정본 한국어로 확인</button>
            </div>
          </div>
          <div id="csom_remix_summary" class="csom_output"></div>
          <div id="csom_remix_ko_preview" class="csom_pre" style="display:none;"></div>
          <details class="csom_box" style="padding:8px;">
            <summary class="csom_label" style="cursor:pointer; font-size:12.5px;">✏️ 수정된 캐시트 직접 다듬기 (저장 전 미세 수정)</summary>
            <div style="display:flex; flex-direction:column; gap:6px; margin-top:8px;">
              <label class="csom_label" style="font-size:11.5px;">Description</label>
              <textarea id="csom_edit_desc" class="text_pole csom_textarea"></textarea>
              <label class="csom_label" style="font-size:11.5px;">Personality</label>
              <textarea id="csom_edit_pers" class="text_pole csom_textarea" style="min-height:48px;"></textarea>
              <label class="csom_label" style="font-size:11.5px;">Scenario</label>
              <textarea id="csom_edit_scen" class="text_pole csom_textarea" style="min-height:48px;"></textarea>
              <label class="csom_label" style="font-size:11.5px;">First Message</label>
              <textarea id="csom_edit_first" class="text_pole csom_textarea"></textarea>
            </div>
          </details>
          <div class="csom_btn_row">
            <button id="csom_save_clone" type="button" class="menu_button csom_primary_btn">📋 복제본으로 새로 저장 (안전 추천)</button>
            <button id="csom_save_overwrite" type="button" class="menu_button">✏️ 현재 캐릭터에 덮어쓰기</button>
          </div>
        </div>
      </div>

      <!-- TAB 3: PERSONA -->
      <div class="csom_panel" data-panel="persona">
        <div class="csom_box">
          <div class="csom_row">
            <span class="csom_label">이 캐릭터와 어울리는 페르소나 추천</span>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button id="csom_clear_personas" type="button" class="menu_button csom_mini_btn" title="페르소나 추천 비우기">🗑️</button>
              <button id="csom_run_persona" type="button" class="menu_button csom_primary_btn">🍷 3개 추천받기</button>
            </div>
          </div>
          <input id="csom_persona_hint" type="text" class="text_pole csom_sub_input" placeholder="내 취향 한 줄 보태기 (선택 · 예: 동양인 여자, 털털한 성격)" />
          <div id="csom_persona_status" class="csom_status"></div>
        </div>
        <div id="csom_persona_list" style="display:flex; flex-direction:column; gap:8px;"></div>
      </div>

      <!-- TAB 4: GREETINGS -->
      <div class="csom_panel" data-panel="greetings">
        <div id="csom_greetings_list" style="display:flex; flex-direction:column; gap:8px;">
          ${
            greetings.length === 0
              ? `<div class="csom_output">등록된 그리팅이 없습니다.</div>`
              : greetings
                  .map(
                    (g, i) => `
                  <div class="csom_item_card">
                    <div class="csom_item_head">
                      <span class="csom_item_title">${i === 0 ? "⭐ 기본 그리팅 (#0)" : `대체 그리팅 (#${i})`}</span>
                      <div style="display:flex; gap:6px; flex-wrap:wrap;">
                        <button type="button" class="menu_button csom_mini_btn csom_gr_zoom_btn" data-idx="${i}">🔍 크게 보기</button>
                        <button type="button" class="menu_button csom_mini_btn csom_gr_tr_btn" data-idx="${i}">🌐 번역</button>
                        <button type="button" class="menu_button csom_mini_btn csom_primary_btn csom_gr_use_btn" data-idx="${i}">✅ 이걸로 시작</button>
                      </div>
                    </div>
                    <div id="csom_gr_text_${i}" class="csom_pre">${escapeHtml(g)}</div>
                  </div>`
                  )
                  .join("")
          }
        </div>
      </div>
    `;

    // Tab switching
    const tabBtns = dynamicBody.querySelectorAll(".csom_tab_btn");
    const panels = dynamicBody.querySelectorAll(".csom_panel");
    tabBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.tab;
        tabBtns.forEach((b) => b.classList.toggle("active", b === btn));
        panels.forEach((p) => p.classList.toggle("active", p.dataset.panel === target));
      });
    });

    // Spoiler toggle
    const spoilerChk = dynamicBody.querySelector("#csom_spoiler_free");
    spoilerChk.addEventListener("change", () => {
      s.spoilerFree = spoilerChk.checked;
      saveSettings();
    });

    // TAB 1: X-Ray
    const xrayBtn = dynamicBody.querySelector("#csom_run_xray");
    const xrayOut = dynamicBody.querySelector("#csom_xray_out");
    if (cState.xrayText) {
      renderMarkdownHtml(xrayOut, cState.xrayText);
    }
    if (cState.xrayRunning) {
      xrayBtn.textContent = "⏹️ 중지";
      if (!cState.xrayText) xrayOut.textContent = "🍷 캐릭터 시음을 준비하고 있어요...";
    }

    let triggerAutoFieldsAndGreetings = () => {};
    xrayBtn.addEventListener("click", async () => {
      if (cState.xrayRunning) {
        cState.xrayAbort?.abort();
        return;
      }
      const ac = new AbortController();
      cState.xrayAbort = ac;
      cState.xrayRunning = true;
      cState.xrayText = "";
      xrayBtn.textContent = "⏹️ 중지";
      xrayOut.textContent = "🍷 캐릭터 시음을 준비하고 있어요...";
      if (s.autoTranslate) {
        triggerAutoFieldsAndGreetings();
      }
      try {
        const lore = await collectLorebookSummary(char);
        const spoilerRule = s.spoilerFree
          ? "중요한 반전, 숨겨진 흑막/진실, 후반부 스포일러는 절대 밝히지 말고 '스포일러 주의 요소 있음' 정도로만 살짝 언급하세요."
          : "숨겨진 비밀이나 반전 설정까지 솔직하게 포함해서 알려주세요.";
        const sys = `당신은 센스 있는 '캐릭터 소믈리에'입니다. 영어 AI 캐릭터 시트를 읽고, 한국 유저가 한눈에 이 캐릭터의 맛을 파악할 수 있도록 아래 항목으로 깔끔하고 읽기 쉬운 한국어 시음평을 작성하세요.
${spoilerRule}

반드시 아래 5개 항목을 이모지와 함께 작성하세요:
🍷 **한 줄 시음평:** (이 캐릭터의 핵심 매력과 분위기 한 문장)
🎭 **성격 · 말투:** (핵심 성격 3가지, 말투 특징)
🌍 **세계관 · 배경:** (시대/장소/상황 요약)
🤝 **유저와의 현재 관계:** (초면인지, 이미 연인/적/지인 등 관계가 박혀있는지, 유저 강제 설정이 있는지 꼭 짚어주세요!)
⚙️ **특수 요소:** (상태창, 시스템 규칙, 트리거 등 특이사항 유무)`;

        const prompt = `Character Name: ${char.name}
[Description]
${fields.desc}

[Personality]
${fields.pers}

[Scenario]
${fields.scen}

[First Message]
${fields.first.slice(0, 1200)}

[Lorebook]
${lore || "(None)"}`;

        const finalXray = await callAI(sys, prompt, {
          onDelta: (full) => {
            cState.xrayText = full;
            if (liveUI?.chid === chid && liveUI.xrayOut) {
              renderMarkdownHtml(liveUI.xrayOut, full);
            }
          },
          temperature: 0.35,
          maxTokens: 8192,
          signal: ac.signal,
        });
        cState.xrayText = finalXray;
        saveCharState(chid);
        notifySommelierDone("X-레이 감별", chid, "xray");
      } catch (err) {
        cState.xrayText = err?.name === "AbortError" ? "⏹️ 감별이 취소되었습니다." : `⚠️ 오류: ${err.message}`;
        if (liveUI?.chid === chid && liveUI.xrayOut) {
          liveUI.xrayOut.textContent = cState.xrayText;
        }
      } finally {
        cState.xrayRunning = false;
        cState.xrayAbort = null;
        if (liveUI?.chid === chid && liveUI.xrayBtn) {
          liveUI.xrayBtn.textContent = "🍷 감별 시작";
        }
      }
    });

    dynamicBody.querySelector("#csom_clear_xray")?.addEventListener("click", () => {
      cState.xrayText = "";
      saveCharState(chid);
      xrayOut.textContent = "버튼을 누르면 영어 설정집을 읽고 한눈에 한국어로 시음평을 뽑아드려요.";
    });

    // TAB 1: Field translators & zoom
    const fieldOriginalMap = { desc: fields.desc, pers: fields.pers, scen: fields.scen };
    const fieldTranslatedMap = cState.fieldTranslated || (cState.fieldTranslated = {});
    const fieldStateMap = {};
    dynamicBody.querySelectorAll(".csom_tr_field_btn").forEach((btn) => {
      const key = btn.dataset.key;
      if (fieldTranslatedMap[key]) {
        const box = dynamicBody.querySelector(`#csom_field_${key}`);
        if (box) box.textContent = fieldTranslatedMap[key];
        fieldStateMap[key] = "ko";
        btn.textContent = "🔤 원문";
      }
    });
    dynamicBody.querySelectorAll(".csom_zoom_field_btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.key;
        const box = dynamicBody.querySelector(`#csom_field_${key}`);
        showLargeTextPopup(btn.dataset.title || "원문 보기", box?.textContent || "");
      });
    });
    const translateField = async (btn) => {
      const key = btn.dataset.key;
      const box = dynamicBody.querySelector(`#csom_field_${key}`);
      const orig = fieldOriginalMap[key];
      if (!orig) return;

      if (fieldStateMap[key] === "ko" && fieldTranslatedMap[key]) {
        box.textContent = orig;
        fieldStateMap[key] = "en";
        btn.textContent = "🌐 번역";
        return;
      }
      if (fieldTranslatedMap[key]) {
        box.textContent = fieldTranslatedMap[key];
        fieldStateMap[key] = "ko";
        btn.textContent = "🔤 원문";
        return;
      }

      btn.disabled = true;
      btn.textContent = "번역 중...";
      try {
        const ko = await translateToKorean(orig);
        fieldTranslatedMap[key] = ko;
        fieldStateMap[key] = "ko";
        saveCharState(chid);
        box.textContent = ko;
        btn.textContent = "🔤 원문";
      } catch (err) {
        toastr.error(`번역 실패: ${err.message}`);
        btn.textContent = "🌐 번역";
      } finally {
        btn.disabled = false;
      }
    };
    dynamicBody.querySelectorAll(".csom_tr_field_btn").forEach((btn) => {
      btn.addEventListener("click", () => translateField(btn));
    });

    // TAB 2: Remix (toggleable preset chips)
    const remixInput = dynamicBody.querySelector("#csom_remix_prompt");
    dynamicBody.querySelectorAll(".csom_chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const preset = chip.dataset.preset;
        const lines = remixInput.value
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const existsIdx = lines.indexOf(preset);
        if (existsIdx !== -1) {
          lines.splice(existsIdx, 1);
          chip.classList.remove("active");
        } else {
          lines.push(preset);
          chip.classList.add("active");
        }
        remixInput.value = lines.join("\n");
      });
    });

    let pendingRemix = cState.pendingRemix;
    const remixBtn = dynamicBody.querySelector("#csom_run_remix");
    const remixStatus = dynamicBody.querySelector("#csom_remix_status");
    const remixResultBox = dynamicBody.querySelector("#csom_remix_result_box");
    const remixSummary = dynamicBody.querySelector("#csom_remix_summary");
    const remixKoPreview = dynamicBody.querySelector("#csom_remix_ko_preview");
    const remixFirstChk = dynamicBody.querySelector("#csom_remix_firstmes");
    const editDesc = dynamicBody.querySelector("#csom_edit_desc");
    const editPers = dynamicBody.querySelector("#csom_edit_pers");
    const editScen = dynamicBody.querySelector("#csom_edit_scen");
    const editFirst = dynamicBody.querySelector("#csom_edit_first");

    const syncEditFieldsFromRemix = (rm) => {
      if (!rm) return;
      if (editDesc) editDesc.value = rm.description || "";
      if (editPers) editPers.value = rm.personality || "";
      if (editScen) editScen.value = rm.scenario || "";
      if (editFirst) editFirst.value = rm.first_mes || "";
    };
    const readEditedRemix = () => ({
      description: editDesc ? editDesc.value : pendingRemix?.description || "",
      personality: editPers ? editPers.value : pendingRemix?.personality || "",
      scenario: editScen ? editScen.value : pendingRemix?.scenario || "",
      first_mes: editFirst ? editFirst.value : pendingRemix?.first_mes || "",
    });

    if (cState.remixInstruction) remixInput.value = cState.remixInstruction;
    if (cState.remixRunning) {
      remixBtn.textContent = "⏹️ 중지";
      remixStatus.textContent = "✨ 캐릭터 설정을 취향에 맞게 다듬고 있어요...";
    } else if (cState.pendingRemix) {
      remixSummary.textContent = cState.remixSummary || "수정이 완료되었습니다!";
      remixResultBox.style.display = "flex";
      syncEditFieldsFromRemix(cState.pendingRemix);
      if (cState.remixKo) {
        remixKoPreview.textContent = cState.remixKo;
        remixKoPreview.style.display = "block";
      }
    }

    remixBtn.addEventListener("click", async () => {
      if (cState.remixRunning) {
        cState.remixAbort?.abort();
        return;
      }
      const instruction = remixInput.value.trim();
      if (!instruction) {
        toastr.info("원하는 개조 방향을 입력하거나 위 버튼을 눌러 주세요!");
        return;
      }
      const ac = new AbortController();
      cState.remixAbort = ac;
      cState.remixInstruction = instruction;
      cState.remixRunning = true;
      cState.pendingRemix = null;
      cState.remixKo = "";
      pendingRemix = null;
      remixBtn.textContent = "⏹️ 중지";
      remixStatus.textContent = "✨ 캐릭터 설정을 취향에 맞게 다듬고 있어요...";
      remixResultBox.style.display = "none";
      remixKoPreview.style.display = "none";
      remixKoPreview.textContent = "";

      try {
        const includeFirst = remixFirstChk.checked;
        const sys = `You are a SillyTavern character card editor. Modify the provided character card fields ONLY according to the user's Korean instruction while preserving the character's core personality, writing style, formatting, and {{char}}/{{user}} macros.
Keep the character card fields in their original language (usually English).
${includeFirst ? "Also adjust first_mes smoothly if needed so it matches the new relationship/setting." : "Keep first_mes EXACTLY unchanged."}
Return ONLY valid JSON with these exact keys:
{
  "summary_ko": "한국어로 무엇을 어떻게 바꿨는지 2~3줄 요약",
  "description": "updated description",
  "personality": "updated personality",
  "scenario": "updated scenario",
  "first_mes": "updated or original first_mes"
}`;

        const prompt = `[User Instruction]
${instruction}

[Original Description]
${fields.desc}

[Original Personality]
${fields.pers}

[Original Scenario]
${fields.scen}

[Original First Message]
${includeFirst ? fields.first : "(Keep unchanged)"}`;

        const raw = await callAI(sys, prompt, { temperature: 0.3, maxTokens: 8192, signal: ac.signal });
        const parsed = extractJsonObject(raw);
        if (!parsed || typeof parsed.description !== "string") {
          throw new Error("개조 결과를 정리하는 데 실패했어요. 다시 한 번 시도해 주세요.");
        }
        cState.pendingRemix = {
          description: parsed.description ?? fields.desc,
          personality: parsed.personality ?? fields.pers,
          scenario: parsed.scenario ?? fields.scen,
          first_mes: includeFirst ? (parsed.first_mes ?? fields.first) : fields.first,
        };
        cState.remixSummary = parsed.summary_ko || "수정이 완료되었습니다!";
        pendingRemix = cState.pendingRemix;
        saveCharState(chid);

        if (liveUI?.chid === chid && liveUI.remixResultBox) {
          liveUI.remixSummary.textContent = cState.remixSummary;
          liveUI.syncEditFieldsFromRemix?.(cState.pendingRemix);
          liveUI.remixResultBox.style.display = "flex";
          liveUI.remixStatus.textContent = "✅ 미리보기 준비 완료! 아래에서 복제 저장 또는 덮어쓰기를 선택하세요.";
          if (s.autoTranslate) {
            liveUI.remixTrBtn.click();
          }
        }
        notifySommelierDone("취향 개조", chid, "remix");
      } catch (err) {
        if (liveUI?.chid === chid && liveUI.remixStatus) {
          liveUI.remixStatus.textContent = err?.name === "AbortError" ? "⏹️ 개조가 취소되었습니다." : `⚠️ 오류: ${err.message}`;
        }
      } finally {
        cState.remixRunning = false;
        cState.remixAbort = null;
        if (liveUI?.chid === chid && liveUI.remixBtn) {
          liveUI.remixBtn.textContent = "✨ 개조 미리보기";
        }
      }
    });

    const remixTrBtn = wrapper.querySelector("#csom_remix_tr_btn");
    remixTrBtn.addEventListener("click", async () => {
      if (!pendingRemix) return;
      remixTrBtn.disabled = true;
      remixTrBtn.textContent = "번역 중...";
      try {
        const textToTr = `[Description]\n${pendingRemix.description}\n\n[Scenario]\n${pendingRemix.scenario}\n\n[First Message]\n${pendingRemix.first_mes}`;
        const ko = await translateToKorean(textToTr);
        cState.remixKo = ko;
        saveCharState(chid);
        remixKoPreview.textContent = ko;
        remixKoPreview.style.display = "block";
      } catch (err) {
        toastr.error(`번역 실패: ${err.message}`);
      } finally {
        remixTrBtn.disabled = false;
        remixTrBtn.textContent = "🌐 수정본 한국어로 확인";
      }
    });

    dynamicBody.querySelector("#csom_clear_remix")?.addEventListener("click", () => {
      cState.pendingRemix = null;
      cState.remixSummary = "";
      cState.remixKo = "";
      pendingRemix = null;
      saveCharState(chid);
      remixResultBox.style.display = "none";
      remixKoPreview.style.display = "none";
      remixKoPreview.textContent = "";
      remixStatus.textContent = "";
    });

    const saveCloneBtn = wrapper.querySelector("#csom_save_clone");
    saveCloneBtn.addEventListener("click", async () => {
      if (!pendingRemix) return;
      saveCloneBtn.disabled = true;
      remixStatus.textContent = "📋 복제본 생성 중...";
      try {
        await duplicateAndSaveCharacter(char.avatar, readEditedRemix());
        toastr.success("복제본으로 안전하게 저장하고 전환했어요!");
        remixStatus.textContent = "🎉 복제본 저장 완료! 새 캐릭터로 전환되었습니다.";
      } catch (err) {
        toastr.error(err.message);
        remixStatus.textContent = `⚠️ ${err.message}`;
      } finally {
        saveCloneBtn.disabled = false;
      }
    });

    const saveOverwriteBtn = wrapper.querySelector("#csom_save_overwrite");
    saveOverwriteBtn.addEventListener("click", async () => {
      if (!pendingRemix) return;
      const ok = await callGenericPopup(
        `<b>${escapeHtml(char.name)}</b> 원본에 바로 덮어쓸까요?<br><small>(원본을 남기려면 '복제본으로 새로 저장'을 추천해요)</small>`,
        POPUP_TYPE.CONFIRM
      );
      if (!ok) return;
      saveOverwriteBtn.disabled = true;
      remixStatus.textContent = "✏️ 저장 중...";
      try {
        await mergeCharacterAttributes(char.avatar, readEditedRemix());
        await getCharacters();
        await selectCharacterById(chid);
        toastr.success("현재 캐릭터에 반영되었습니다!");
        remixStatus.textContent = "🎉 덮어쓰기 완료!";
      } catch (err) {
        toastr.error(err.message);
        remixStatus.textContent = `⚠️ ${err.message}`;
      } finally {
        saveOverwriteBtn.disabled = false;
      }
    });

    // TAB 3: Persona pairings
    const personaBtn = dynamicBody.querySelector("#csom_run_persona");
    const personaHint = dynamicBody.querySelector("#csom_persona_hint");
    const personaStatus = dynamicBody.querySelector("#csom_persona_status");
    const personaList = dynamicBody.querySelector("#csom_persona_list");

    const renderPersonaCards = (arr) => {
      if (!personaList) return;
      personaList.innerHTML = "";
      arr.forEach((item, idx) => {
        const card = document.createElement("div");
        card.className = "csom_item_card";
        card.innerHTML = `
          <div class="csom_item_head">
            <span class="csom_item_title">🍷 #${idx + 1} ${escapeHtml(item.title_ko || "추천 페르소나")}</span>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="menu_button csom_mini_btn csom_p_tr">🌐 번역</button>
              <button type="button" class="menu_button csom_mini_btn csom_p_del" title="이 추천 삭제">✕</button>
            </div>
          </div>
          <div style="font-size:12.5px; opacity:0.9;">${escapeHtml(item.concept_ko || "")}</div>
          <div class="csom_pre csom_p_en"><b>Name:</b> ${escapeHtml(item.name_en || "User")}\n${escapeHtml(item.description_en || "")}</div>
          <div class="csom_btn_row">
            <button type="button" class="menu_button csom_mini_btn csom_p_save">💾 페르소나로 저장</button>
            <button type="button" class="menu_button csom_mini_btn csom_primary_btn csom_p_apply">💾 저장 후 바로 적용</button>
          </div>
        `;
        const trBtn = card.querySelector(".csom_p_tr");
        const preBox = card.querySelector(".csom_p_en");
        let showingKo = Boolean(item.koCache);
        const origHtml = preBox.innerHTML;
        if (item.koCache) {
          preBox.textContent = item.koCache;
          trBtn.textContent = "🔤 원문";
        }
        trBtn.addEventListener("click", async () => {
          if (showingKo) {
            preBox.innerHTML = origHtml;
            showingKo = false;
            trBtn.textContent = "🌐 번역";
            return;
          }
          if (item.koCache) {
            preBox.textContent = item.koCache;
            showingKo = true;
            trBtn.textContent = "🔤 원문";
            return;
          }
          trBtn.disabled = true;
          trBtn.textContent = "번역 중...";
          try {
            item.koCache = await translateToKorean(item.description_en || "");
            saveCharState(chid);
            preBox.textContent = item.koCache;
            showingKo = true;
            trBtn.textContent = "🔤 원문";
          } catch (err) {
            toastr.error(`번역 실패: ${err.message}`);
            trBtn.textContent = "🌐 번역";
          } finally {
            trBtn.disabled = false;
          }
        });

        const doSave = async (applyNow, btnEl) => {
          btnEl.disabled = true;
          try {
            await createPersonaFromRecommendation(
              item.name_en || `Persona ${idx + 1}`,
              item.description_en || "",
              item.title_ko || "",
              applyNow
            );
            toastr.success(
              applyNow
                ? `'${item.name_en}' 페르소나를 생성하고 바로 적용했어요!`
                : `'${item.name_en}' 페르소나를 저장했어요!`
            );
          } catch (err) {
            toastr.error(err.message);
          } finally {
            btnEl.disabled = false;
          }
        };

        card.querySelector(".csom_p_del").addEventListener("click", () => {
          cState.personas.splice(idx, 1);
          saveCharState(chid);
          renderPersonaCards(cState.personas);
          if (cState.personas.length === 0) personaStatus.textContent = "";
        });
        card.querySelector(".csom_p_save").addEventListener("click", (e) => doSave(false, e.currentTarget));
        card.querySelector(".csom_p_apply").addEventListener("click", (e) => doSave(true, e.currentTarget));
        personaList.appendChild(card);
        if (s.autoTranslate && !item.koCache) {
          trBtn.click();
        }
      });
    };

    if (cState.personaHint) personaHint.value = cState.personaHint;
    if (cState.personaRunning) {
      personaBtn.textContent = "⏹️ 중지";
      personaStatus.textContent = "🍷 이 캐릭터와 케미가 터질 페르소나 3개를 고르고 있어요...";
    } else if (cState.personas.length > 0) {
      personaStatus.textContent = "✅ 페르소나 페어링 3종이 준비되었습니다!";
      renderPersonaCards(cState.personas);
    }

    personaBtn.addEventListener("click", async () => {
      if (cState.personaRunning) {
        cState.personaAbort?.abort();
        return;
      }
      const ac = new AbortController();
      cState.personaAbort = ac;
      cState.personaRunning = true;
      cState.personaHint = personaHint.value.trim();
      cState.personas = [];
      personaBtn.textContent = "⏹️ 중지";
      personaStatus.textContent = "🍷 이 캐릭터와 케미가 터질 페르소나 3개를 고르고 있어요...";
      personaList.innerHTML = "";
      try {
        const hint = cState.personaHint;
        const sys = `You are a 'Character Sommelier' pairing user personas with a roleplay character.
Recommend 3 distinct, fun, high-chemistry user persona concepts tailored to this character's world, tone, and dynamic.
CRITICAL RULES (MUST OBEY):
1. First check whether {{user}} and {{char}} are strangers (first meeting) or already acquainted in Description/Personality/Scenario/First Message. If they are strangers / meeting for the first time, ALL 3 personas MUST be 100% strangers with NO prior acquaintance, shared past, or pre-existing colleague/friend/lover ties.
2. In "description_en", describe ONLY the user persona's own appearance, personality, vibe, and independent occupation/background. NEVER mention {{char}}'s name or invent a shared history with {{char}} inside the persona description.
${hint ? `3. Subtly incorporate the user's optional preference: "${hint}".` : ""}
Return ONLY a valid JSON array of 3 objects:
[
  {
    "title_ko": "짧은 한글 컨셉 제목 (예: 호기심 많은 낯선 여행자)",
    "concept_ko": "왜 이 캐릭터와 케미가 좋은지 한국어 2줄 설명",
    "name_en": "Short English Persona Name (e.g. Elena)",
    "description_en": "Concise, vivid English persona description (3-5 sentences: appearance, vibe, independent background, personality) ready for SillyTavern Persona."
  }
]`;
        const activeDesc = pendingRemix ? pendingRemix.description : fields.desc;
        const activePers = pendingRemix ? pendingRemix.personality : fields.pers;
        const activeScen = pendingRemix ? pendingRemix.scenario : fields.scen;
        const activeFirst = pendingRemix ? pendingRemix.first_mes : fields.first;
        const prompt = `Character: ${char.name}\n[Description]\n${activeDesc}\n[Personality]\n${activePers}\n[Scenario]\n${activeScen}\n[First Message]\n${activeFirst.slice(0, 1800)}`;
        const raw = await callAI(sys, prompt, { temperature: 0.65, maxTokens: 6144, signal: ac.signal });
        const arr = extractJsonObject(raw);
        if (!Array.isArray(arr) || arr.length === 0) {
          throw new Error("추천 결과를 읽는 데 실패했어요. 다시 눌러주세요.");
        }
        cState.personas = arr.slice(0, 3);
        saveCharState(chid);
        if (liveUI?.chid === chid && liveUI.personaList) {
          liveUI.personaStatus.textContent = "✅ 페르소나 페어링 3종이 준비되었습니다!";
          liveUI.renderPersonaCards(cState.personas);
        }
        notifySommelierDone("페르소나 3종 추천", chid, "persona");
      } catch (err) {
        if (liveUI?.chid === chid && liveUI.personaStatus) {
          liveUI.personaStatus.textContent = err?.name === "AbortError" ? "⏹️ 추천이 취소되었습니다." : `⚠️ 오류: ${err.message}`;
        }
      } finally {
        cState.personaRunning = false;
        cState.personaAbort = null;
        if (liveUI?.chid === chid && liveUI.personaBtn) {
          liveUI.personaBtn.textContent = "🍷 3개 추천받기";
        }
      }
    });

    dynamicBody.querySelector("#csom_clear_personas")?.addEventListener("click", () => {
      cState.personas = [];
      saveCharState(chid);
      personaList.innerHTML = "";
      personaStatus.textContent = "";
    });

    // TAB 4: Greetings
    const grTranslated = cState.grTranslated || (cState.grTranslated = {});
    const grState = {};
    dynamicBody.querySelectorAll(".csom_gr_tr_btn").forEach((btn) => {
      const idx = Number(btn.dataset.idx);
      if (grTranslated[idx]) {
        const box = dynamicBody.querySelector(`#csom_gr_text_${idx}`);
        if (box) box.textContent = grTranslated[idx];
        grState[idx] = "ko";
        btn.textContent = "🔤 원문";
      }
    });
    dynamicBody.querySelectorAll(".csom_gr_zoom_btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        const box = dynamicBody.querySelector(`#csom_gr_text_${idx}`);
        showLargeTextPopup(idx === 0 ? "⭐ 기본 그리팅 (#0)" : `대체 그리팅 (#${idx})`, box?.textContent || "");
      });
    });
    const translateGreeting = async (btn) => {
      const idx = Number(btn.dataset.idx);
      const box = dynamicBody.querySelector(`#csom_gr_text_${idx}`);
      const orig = greetings[idx];
      if (!orig) return;

      if (grState[idx] === "ko" && grTranslated[idx]) {
        box.textContent = orig;
        grState[idx] = "en";
        btn.textContent = "🌐 번역";
        return;
      }
      if (grTranslated[idx]) {
        box.textContent = grTranslated[idx];
        grState[idx] = "ko";
        btn.textContent = "🔤 원문";
        return;
      }

      btn.disabled = true;
      btn.textContent = "번역 중...";
      try {
        const ko = await translateToKorean(orig);
        grTranslated[idx] = ko;
        grState[idx] = "ko";
        saveCharState(chid);
        box.textContent = ko;
        btn.textContent = "🔤 원문";
      } catch (err) {
        toastr.error(`번역 실패: ${err.message}`);
        btn.textContent = "🌐 번역";
      } finally {
        btn.disabled = false;
      }
    };
    dynamicBody.querySelectorAll(".csom_gr_tr_btn").forEach((btn) => {
      btn.addEventListener("click", () => translateGreeting(btn));
    });

    let autoQueueRunning = false;
    triggerAutoFieldsAndGreetings = async () => {
      if (autoQueueRunning) return;
      autoQueueRunning = true;
      try {
        const tasks = [];
        dynamicBody.querySelectorAll(".csom_tr_field_btn").forEach((btn) => {
          const key = btn.dataset.key;
          if (fieldOriginalMap[key] && !fieldTranslatedMap[key] && !btn.disabled) {
            tasks.push(() => translateField(btn));
          }
        });
        dynamicBody.querySelectorAll(".csom_gr_tr_btn").forEach((btn) => {
          const idx = Number(btn.dataset.idx);
          if (greetings[idx] && !grTranslated[idx] && !btn.disabled) {
            tasks.push(() => translateGreeting(btn));
          }
        });
        // Run max 2 translations at a time to avoid API 429 rate limits
        for (let i = 0; i < tasks.length; i += 2) {
          await Promise.all(tasks.slice(i, i + 2).map((fn) => fn()));
        }
      } finally {
        autoQueueRunning = false;
      }
    };

    if (s.autoTranslate) {
      // 그리팅 탭 클릭 시에도 아직 번역 안 된 그리팅이 있으면 자동 번역
      dynamicBody.querySelector('.csom_tab_btn[data-tab="greetings"]')?.addEventListener("click", () => {
        if (s.autoTranslate) triggerAutoFieldsAndGreetings();
      });
    }

    wrapper.querySelectorAll(".csom_gr_use_btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.dataset.idx);
        const chosen = greetings[idx];
        if (!chosen) return;

        if (Array.isArray(chat) && chat.length === 1 && !chat[0]?.is_user) {
          chat[0].mes = chosen;
          if (Array.isArray(chat[0].swipes) && idx < chat[0].swipes.length) {
            chat[0].swipe_id = idx;
          }
          await saveChatConditional();
          await reloadCurrentChat();
          toastr.success(`#${idx} 그리팅으로 변경했어요!`);
        } else {
          await navigator.clipboard?.writeText(chosen).catch(() => {});
          toastr.info("이미 대화가 진행 중이어서 선택한 그리팅을 클립보드에 복사했어요. 새 채팅에서 바로 붙여넣거나 스와이프로 고를 수 있어요!");
        }
      });
    });

    liveUI = {
      chid,
      xrayOut,
      xrayBtn,
      remixStatus,
      remixResultBox,
      remixSummary,
      syncEditFieldsFromRemix,
      remixBtn,
      remixTrBtn,
      personaStatus,
      personaList,
      personaBtn,
      renderPersonaCards,
    };

    if (forceTab) {
      const targetBtn = dynamicBody.querySelector(`.csom_tab_btn[data-tab="${forceTab}"]`);
      targetBtn?.click();
    }
    };

    const clearAllBtn = wrapper.querySelector("#csom_clear_all_btn");
    clearAllBtn.addEventListener("click", () => {
      clearSavedCharState(selectedChid);
      renderCharacterContent(selectedChid);
      toastr.info("이 캐릭터의 소믈리에 저장 기록을 비웠어요!");
    });

    renderCharacterContent(selectedChid, initialTab);
    charSelect.addEventListener("change", () => {
      renderCharacterContent(Number(charSelect.value));
    });

    await callGenericPopup(wrapper, POPUP_TYPE.TEXT, "", {
      wide: true,
      large: true,
      allowVerticalScrolling: true,
      okButton: "닫기",
    });
  } finally {
    liveUI = null;
    isModalOpen = false;
  }
}

async function selfUpdateExtension() {
  const folder = getExtensionFolderName();
  const btn = document.getElementById("csom_update_btn");
  if (btn) btn.disabled = true;
  try {
    const res = await fetch("/api/extensions/update", {
      method: "POST",
      headers: getRequestHeaders(),
      body: JSON.stringify({ extensionName: folder, global: false }),
    });
    if (!res.ok) {
      throw new Error(`업데이트 실패 (${res.status})`);
    }
    const data = await res.json();
    if (data?.isUpToDate) {
      toastr.info("이미 최신 버전이에요!");
    } else {
      toastr.success("업데이트 완료! 새로고침하면 적용됩니다.");
    }
  } catch (err) {
    toastr.error(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function syncWandMenu() {
  const s = getSettings();
  const container = document.getElementById("extensionsMenu");
  if (!container) return;

  const existing = document.getElementById("csom_wand_item");
  if (!s.showInWandMenu) {
    existing?.remove();
    return;
  }
  if (existing) return;

  const item = document.createElement("div");
  item.id = "csom_wand_item";
  item.className = "list-group-item flex-container flexGap5 interactable";
  item.tabIndex = 0;
  item.innerHTML = `
    <div class="extensionsMenuExtensionButton" style="width:1.25em; text-align:center;">🍷</div>
    <span>캐릭터 소믈리에</span>
  `;
  item.addEventListener("click", () => {
    document.getElementById("extensionsMenuButton")?.click();
    openSommelierModal();
  });
  container.appendChild(item);
}

jQuery(async () => {
  try {
    const folder = getExtensionFolderName();
    const html = await $.get(`/scripts/extensions/third-party/${folder}/settings.html`);
    $("#extensions_settings2").append(html);

    const s = getSettings();
    const wandChk = document.getElementById("csom_wand");
    const profileSel = document.getElementById("csom_profile");
    const openBtn = document.getElementById("csom_open_btn");
    const updateBtn = document.getElementById("csom_update_btn");

    if (wandChk) {
      wandChk.checked = s.showInWandMenu;
      wandChk.addEventListener("change", () => {
        s.showInWandMenu = wandChk.checked;
        saveSettings();
        syncWandMenu();
      });
    }

    populateProfileSelect(profileSel);
    profileSel?.addEventListener("change", () => {
      s.profileId = profileSel.value;
      saveSettings();
    });

    openBtn?.addEventListener("click", openSommelierModal);
    updateBtn?.addEventListener("click", selfUpdateExtension);

    syncWandMenu();
    setTimeout(syncWandMenu, 1200);
  } catch (err) {
    console.error(`[${MODULE_NAME}] 초기화 오류:`, err);
  }
});
