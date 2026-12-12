/* Aira - frontend logic
 * - Chat teks + suara dua arah
 * - Avatar PNGTuber: idle / listen / talk (lip-sync via Web Audio AnalyserNode)
 */
(() => {
  "use strict";

  // ---------- Elemen ----------
  const $ = (id) => document.getElementById(id);
  const appEl = $("app");
  const messagesEl = $("messages");
  const composer = $("composer");
  const textInput = $("textInput");
  const sendBtn = $("sendBtn");
  const micBtn = $("micBtn");
  const stopBtn = $("stopBtn");
  const resetBtn = $("resetBtn");
  const voiceToggle = $("voiceToggle");
  const statusText = $("statusText");
  const noticeEl = $("notice");
  const audioEl = $("ttsAudio");
  const avatarLayers = { idle: $("avatarIdle"), listen: $("avatarListen"), talk: $("avatarTalk") };

  // ---------- Konstanta & state ----------
  const SESSION_KEY = "aira.session_id";
  const VOICE_KEY = "aira.voice_enabled";
  const GREETING = "Hai, aku Aira. Aku senang banget kamu mampir. Gimana kabarmu hari ini, mau cerita sesuatu sama aku?";
  const STATUS_LABEL = { idle: "Diam", listening: "Mendengarkan", thinking: "Berpikir", speaking: "Berbicara" };
  const AVATAR_FOR_STATE = { idle: "idle", listening: "listen", thinking: "idle", speaking: "idle" };

  const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const canRecordAudio = !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

  let sessionId = getOrCreateSessionId();
  let voiceEnabled = localStorage.getItem(VOICE_KEY) !== "0";
  let state = "idle";
  let busy = false; // sedang menunggu balasan Aira
  let speakToken = 0; // untuk membatalkan pemutaran yang sudah usang
  let useRecorderFallback = !SpeechRecognitionCtor;

  // ---------- Util ----------
  function generateId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function getOrCreateSessionId() {
    let id = localStorage.getItem(SESSION_KEY);
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      id = generateId();
      localStorage.setItem(SESSION_KEY, id);
    }
    return id;
  }

  let noticeTimer;
  function notify(message, ms = 5000) {
    noticeEl.textContent = message;
    noticeEl.hidden = false;
    clearTimeout(noticeTimer);
    if (ms) noticeTimer = setTimeout(() => (noticeEl.hidden = true), ms);
  }
  function clearNotice() {
    clearTimeout(noticeTimer);
    noticeEl.hidden = true;
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // ---------- State & avatar ----------
  function showAvatar(name) {
    for (const [key, img] of Object.entries(avatarLayers)) img.classList.toggle("is-active", key === name);
  }

  function setState(next) {
    state = next;
    appEl.dataset.state = next;
    statusText.textContent = STATUS_LABEL[next];
    showAvatar(AVATAR_FOR_STATE[next]);
    micBtn.setAttribute("aria-pressed", String(next === "listening"));
    const micLabel = next === "listening" ? "Berhenti merekam" : "Bicara dengan Aira";
    micBtn.title = micLabel;
    micBtn.setAttribute("aria-label", micLabel);
    const canStop = next === "thinking" || next === "speaking";
    stopBtn.hidden = !canStop;
    stopBtn.disabled = !canStop;
  }

  // ---------- Pesan ----------
  function addMessage(role, text, extraClass = "") {
    const wrap = document.createElement("div");
    wrap.className = `msg ${role === "user" ? "user" : "aira"} ${extraClass}`.trim();
    if (role !== "user") {
      const author = document.createElement("span");
      author.className = "msg-author";
      author.textContent = "Aira";
      wrap.append(author);
    }
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = text;
    wrap.append(bubble);
    messagesEl.append(wrap);
    scrollToBottom();
    return wrap;
  }

  function addTyping() {
    const wrap = document.createElement("div");
    wrap.className = "msg aira typing";
    wrap.innerHTML = '<span class="msg-author">Aira</span><div class="bubble"><i></i><i></i><i></i></div>';
    messagesEl.append(wrap);
    scrollToBottom();
    return wrap;
  }

  async function loadHistory() {
    messagesEl.textContent = "";
    try {
      const res = await fetch(`/api/chat?session_id=${encodeURIComponent(sessionId)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { messages = [] } = await res.json();
      if (!messages.length) return addMessage("assistant", GREETING);
      for (const m of messages) addMessage(m.role, m.content);
    } catch (err) {
      console.warn("Gagal memuat riwayat:", err);
      addMessage("assistant", GREETING);
      notify("Riwayat obrolan belum bisa dimuat. Kamu tetap bisa ngobrol dengan Aira.");
    }
  }

  // ---------- Web Audio (lip-sync) ----------
  let audioCtx = null;
  let analyser = null;
  let lipRaf = 0;

  function ensureAudioGraph() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      audioCtx = new Ctx();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.3;
      // Sambungkan elemen <audio> -> analyser -> speaker (hanya boleh dibuat sekali)
      const source = audioCtx.createMediaElementSource(audioEl);
      source.connect(analyser);
      analyser.connect(audioCtx.destination);
    }
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return true;
  }

  function startLipSync() {
    stopLipSync();
    if (!analyser) return;
    const buf = new Uint8Array(analyser.fftSize);
    let peak = 0.05;
    let open = false;
    let lastToggle = 0;

    const tick = (now) => {
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / buf.length);
      peak = Math.max(rms, peak * 0.995); // puncak volume yang perlahan meluruh -> ambang adaptif
      const wantOpen = rms > Math.max(0.025, peak * 0.4);
      if (wantOpen !== open && now - lastToggle > 60) {
        open = wantOpen;
        lastToggle = now;
        showAvatar(open ? "talk" : "idle");
      }
      lipRaf = requestAnimationFrame(tick);
    };
    lipRaf = requestAnimationFrame(tick);
  }

  function stopLipSync() {
    cancelAnimationFrame(lipRaf);
    lipRaf = 0;
    if (state !== "listening") showAvatar("idle");
  }

  // ---------- Suara balasan (TTS) & Hentikan Aira ----------
  let endPlayback = null; // resolver untuk menghentikan promise pemutaran yang sedang berjalan
  let fallbackFlap = 0;
  let chatAbort = null;
  let ttsAbort = null;
  let sttAbort = null;
  let activeTypingEl = null;

  function stopSpeaking() {
    speakToken++;
    if (ttsAbort) {
      ttsAbort.abort();
      ttsAbort = null;
    }
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    clearInterval(fallbackFlap);
    fallbackFlap = 0;
    audioEl.onended = audioEl.onerror = null;
    audioEl.pause();
    try {
      audioEl.currentTime = 0;
    } catch { /* belum ada media termuat */ }
    stopLipSync();
    if (endPlayback) {
      const resolve = endPlayback;
      endPlayback = null;
      resolve();
    }
    if (audioEl.src) {
      URL.revokeObjectURL(audioEl.src);
      audioEl.removeAttribute("src");
      audioEl.load();
    }
  }

  function stopAira() {
    reqId++;
    if (chatAbort) {
      chatAbort.abort();
      chatAbort = null;
    }
    if (sttAbort) {
      sttAbort.abort();
      sttAbort = null;
    }
    if (activeTypingEl) {
      activeTypingEl.remove();
      activeTypingEl = null;
    }
    busy = false;
    sendBtn.disabled = false;
    stopSpeaking();
    setState("idle");
    showAvatar("idle");
  }

  async function playServerTts(text, token) {
    const controller = new AbortController();
    ttsAbort = controller;
    let res;
    try {
      res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
    } finally {
      if (ttsAbort === controller) ttsAbort = null;
    }
    if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
    const blob = await res.blob();
    if (token !== speakToken) return; // dibatalkan saat menunggu

    const hasGraph = ensureAudioGraph();
    audioEl.src = URL.createObjectURL(blob);
    audioEl.currentTime = 0;
    await audioEl.play(); // melempar error jika diblokir autoplay -> ditangani fallback
    if (token !== speakToken) {
      audioEl.pause();
      try { audioEl.currentTime = 0; } catch { /* abaikan */ }
      return;
    }

    setState("speaking");
    if (hasGraph) startLipSync();
    else fakeFlap();

    let finish;
    await new Promise((resolve) => {
      finish = resolve;
      endPlayback = resolve;
      audioEl.onended = audioEl.onerror = () => resolve();
    });
    if (endPlayback === finish) endPlayback = null;
    audioEl.onended = audioEl.onerror = null;
  }

  // Animasi mulut sederhana ketika tidak ada data volume (mis. speechSynthesis)
  function fakeFlap() {
    clearInterval(fallbackFlap);
    let open = false;
    fallbackFlap = setInterval(() => {
      open = !open;
      showAvatar(open ? "talk" : "idle");
    }, 140);
  }

  function speakWithBrowser(text, token) {
    return new Promise((resolve, reject) => {
      if (!("speechSynthesis" in window)) return reject(new Error("speechSynthesis tidak didukung"));
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = "id-ID";
      const voice = speechSynthesis.getVoices().find((v) => v.lang?.toLowerCase().startsWith("id"));
      if (voice) utter.voice = voice;
      utter.pitch = 1.25;
      utter.rate = 1.02;
      const done = () => {
        if (token === speakToken) clearInterval(fallbackFlap);
        if (endPlayback === done) endPlayback = null;
        resolve();
      };
      utter.onstart = () => {
        if (token !== speakToken) return;
        setState("speaking");
        fakeFlap();
      };
      utter.onend = done;
      utter.onerror = done;
      endPlayback = done;
      speechSynthesis.speak(utter);
    });
  }

  async function speak(text) {
    if (!voiceEnabled || !text) return;
    stopSpeaking();
    const token = speakToken;
    try {
      await playServerTts(text, token);
    } catch (err) {
      if (token !== speakToken || err?.name === "AbortError") return;
      console.warn("TTS server gagal, memakai suara browser:", err);
      try {
        await speakWithBrowser(text, token);
      } catch (err2) {
        console.warn("Suara tidak bisa diputar:", err2);
        notify("Suara Aira belum bisa diputar di browser ini.");
      }
    }
    if (token === speakToken) {
      stopLipSync();
      setState("idle");
    }
  }

  // ---------- Kirim pesan ----------
  let reqId = 0; // penanda permintaan aktif; naik saat kirim pesan baru atau reset

  async function sendMessage(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return;

    // Auto-interrupt jika Aira sedang berpikir atau berbicara
    if (state === "speaking" || state === "thinking" || busy || chatAbort || ttsAbort) {
      stopAira();
    }
    ensureAudioGraph(); // dibuat saat ada gestur user agar audio boleh diputar otomatis
    clearNotice();

    const myReq = ++reqId;
    const controller = new AbortController();
    chatAbort = controller;
    busy = true;
    textInput.value = "";
    addMessage("user", text);
    setState("thinking");
    const typing = addTyping();
    activeTypingEl = typing;

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, message: text }),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      typing.remove();
      if (activeTypingEl === typing) activeTypingEl = null;
      if (chatAbort === controller) chatAbort = null;
      if (myReq !== reqId) return; // dibatalkan oleh stopAira / reset
      if (!res.ok || !data.reply) throw new Error(data.error || `HTTP ${res.status}`);

      addMessage("assistant", data.reply);
      busy = false; // user boleh langsung menyela saat Aira bicara
      if (voiceEnabled) await speak(data.reply);
      else setState("idle");
    } catch (err) {
      typing.remove();
      if (activeTypingEl === typing) activeTypingEl = null;
      if (chatAbort === controller) chatAbort = null;
      if (myReq !== reqId || err?.name === "AbortError") return;
      console.error(err);
      addMessage("assistant", err.message || "Maaf, aku lagi kesulitan menjawab. Coba lagi ya.", "error");
      setState("idle");
    } finally {
      if (myReq === reqId) {
        busy = false;
        sendBtn.disabled = false;
        if (state === "idle") textInput.focus({ preventScroll: true });
      }
    }
  }

  // ---------- Mikrofon ----------
  const SPEECH_SILENCE_MS = 3000;
  const RECORDER_SILENCE_MS = 3500;
  const NO_SPEECH_TIMEOUT_MS = 10000;

  let recognition = null;
  let finishSpeech = null;
  let recorder = null;
  let recorderShouldSend = true;
  let recStream = null;
  let recTimers = [];

  function stopListening({ send = true } = {}) {
    if (finishSpeech) {
      finishSpeech({ send });
      return;
    }
    if (recorder && recorder.state !== "inactive") {
      recorderShouldSend = send;
      recorder.stop();
    }
  }

  let micStarting = false;

  function startListening() {
    if (state === "listening") return stopListening({ send: true });
    if (micStarting) return;
    // Auto-interrupt jika Aira masih berpikir atau berbicara
    if (state === "speaking" || state === "thinking" || busy || chatAbort || ttsAbort) {
      stopAira();
    }
    clearNotice();
    ensureAudioGraph();
    if (useRecorderFallback) {
      micStarting = true;
      startRecorder().finally(() => (micStarting = false));
    } else {
      startSpeechRecognition();
    }
  }

  // -- Mode utama: Web Speech API (continuous + silence timer 3 detik) --
  function startSpeechRecognition() {
    let active = true;
    let finished = false;
    let committedText = "";
    let sessionFinal = "";
    let sessionInterim = "";
    let hasSpoken = false;
    let gotError = false;
    let silenceTimer = 0;
    let noInputTimer = 0;
    const prefixText = textInput.value.trim();

    const composeText = () =>
      [prefixText, committedText, sessionFinal, sessionInterim]
        .map((s) => s.trim())
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

    const clearTimers = () => {
      clearTimeout(silenceTimer);
      clearTimeout(noInputTimer);
      silenceTimer = 0;
      noInputTimer = 0;
    };

    const complete = ({ send = true, fromSilence = false, silentStart = false } = {}) => {
      if (finished) return;
      finished = true;
      active = false;
      finishSpeech = null;
      clearTimers();

      const rec = recognition;
      recognition = null;
      if (rec) {
        rec.onstart = rec.onresult = rec.onspeechstart = rec.onerror = rec.onend = null;
        try { rec.stop(); } catch { /* sudah berhenti */ }
      }

      const text = (textInput.value || composeText()).trim();
      if (send && text) {
        // sendMessage langsung memindahkan status dari listening -> thinking (avatar-listen tetap aktif sampai terkirim)
        sendMessage(text);
      } else {
        setState("idle");
        if (!gotError && (fromSilence || silentStart)) {
          notify("Aku belum menangkap suaramu. Coba lagi ya.");
        }
      }
    };

    const resetSilenceTimer = () => {
      clearTimeout(noInputTimer);
      noInputTimer = 0;
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        complete({ send: true, fromSilence: true });
      }, SPEECH_SILENCE_MS);
    };

    finishSpeech = complete;

    const bindAndStart = () => {
      const rec = new SpeechRecognitionCtor();
      recognition = rec;
      rec.lang = "id-ID";
      rec.interimResults = true;
      rec.continuous = true;
      rec.maxAlternatives = 1;

      rec.onstart = () => {
        if (!active) return;
        if (state !== "listening") setState("listening");
        if (!hasSpoken && !noInputTimer && !silenceTimer) {
          noInputTimer = setTimeout(() => {
            complete({ send: false, silentStart: true });
          }, NO_SPEECH_TIMEOUT_MS);
        }
      };

      rec.onspeechstart = () => {
        if (!active) return;
        resetSilenceTimer();
      };

      rec.onresult = (event) => {
        if (!active) return;
        const finals = [];
        const interims = [];
        for (let i = 0; i < event.results.length; i++) {
          const r = event.results[i];
          const chunk = r[0]?.transcript?.trim();
          if (!chunk) continue;
          if (r.isFinal) finals.push(chunk);
          else interims.push(chunk);
        }
        sessionFinal = finals.join(" ");
        sessionInterim = interims.join(" ");

        const full = composeText();
        if (full) {
          hasSpoken = true;
          textInput.value = full;
          textInput.scrollLeft = textInput.scrollWidth;
          resetSilenceTimer();
        }
      };

      rec.onerror = (event) => {
        if (!active) return;
        const code = event.error;
        // Abaikan no-speech sementara agar jeda 3 detik tetap dijaga oleh timer sendiri
        if (code === "no-speech" || code === "aborted") return;

        gotError = true;
        if (code === "not-allowed" || code === "service-not-allowed") {
          if (canRecordAudio && code === "service-not-allowed") {
            useRecorderFallback = true;
            notify("Pengenalan suara bawaan browser tidak tersedia. Coba tekan mikrofon lagi, aku pakai mode cadangan.");
          } else {
            notify("Izin mikrofon ditolak. Aktifkan akses mikrofon di pengaturan browser ya.");
          }
        } else if (code === "network" || code === "language-not-supported") {
          if (canRecordAudio) {
            useRecorderFallback = true;
            notify("Pengenalan suara bawaan sedang bermasalah. Tekan mikrofon lagi, aku pakai mode cadangan.");
          } else {
            notify("Pengenalan suara sedang bermasalah. Coba ketik dulu ya.");
          }
        } else {
          notify("Terjadi kendala pada mikrofon. Coba lagi ya.");
        }
        complete({ send: false });
      };

      rec.onend = () => {
        if (!active || finished) return;
        // Jika browser memutus sesi lebih awal saat jeda, simpan hasil sementara & lanjutkan
        // sambil menjaga avatar tetap di avatar-listen.jpg hingga silence timer 3 detik selesai.
        const segment = [sessionFinal, sessionInterim].map((s) => s.trim()).filter(Boolean).join(" ");
        if (segment) committedText = [committedText, segment].filter(Boolean).join(" ");
        sessionFinal = "";
        sessionInterim = "";
        try {
          bindAndStart();
        } catch (err) {
          console.warn("Gagal melanjutkan recognition:", err);
          if (!hasSpoken) complete({ send: false });
        }
      };

      rec.start();
    };

    try {
      bindAndStart();
    } catch (err) {
      console.warn(err);
      complete({ send: false });
    }
  }

  // -- Cadangan: MediaRecorder -> POST /api/stt --
  async function startRecorder() {
    if (!canRecordAudio) return notify("Browser ini belum mendukung perekaman suara. Coba ketik dulu ya.");
    try {
      recStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      console.warn(err);
      return notify("Izin mikrofon ditolak. Aktifkan akses mikrofon di pengaturan browser ya.");
    }

    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((t) =>
      MediaRecorder.isTypeSupported?.(t)
    );
    const chunks = [];
    recorderShouldSend = true;
    recorder = new MediaRecorder(recStream, mimeType ? { mimeType } : undefined);
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    // Deteksi hening agar berhenti otomatis setelah user selesai bicara (jeda 3,5 detik)
    let vadCtx = null;
    try {
      vadCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = vadCtx.createMediaStreamSource(recStream);
      const vad = vadCtx.createAnalyser();
      vad.fftSize = 512;
      src.connect(vad);
      const data = new Uint8Array(vad.fftSize);
      let heardSpeech = false;
      let silentSince = performance.now();
      const timer = setInterval(() => {
        vad.getByteTimeDomainData(data);
        let sum = 0;
        for (const b of data) sum += ((b - 128) / 128) ** 2;
        const rms = Math.sqrt(sum / data.length);
        const now = performance.now();
        if (rms > 0.03) {
          heardSpeech = true;
          silentSince = now;
        } else if (heardSpeech && now - silentSince > RECORDER_SILENCE_MS) stopListening({ send: true });
        else if (!heardSpeech && now - silentSince > 8000) stopListening({ send: true });
      }, 100);
      recTimers.push(timer);
    } catch (err) {
      console.warn("VAD tidak aktif:", err);
    }
    recTimers.push(setTimeout(() => stopListening({ send: true }), 60000)); // batas rekaman 60 detik

    recorder.onstop = async () => {
      recTimers.forEach((t) => { clearInterval(t); clearTimeout(t); });
      recTimers = [];
      recStream?.getTracks().forEach((t) => t.stop());
      recStream = null;
      vadCtx?.close().catch(() => {});
      const type = recorder?.mimeType || mimeType || "audio/webm";
      recorder = null;

      if (!recorderShouldSend) {
        setState("idle");
        return;
      }

      const blob = new Blob(chunks, { type });
      if (blob.size < 1500) {
        setState("idle");
        return notify("Aku belum menangkap suaramu. Coba lagi ya.");
      }
      setState("thinking");
      const myReq = reqId;
      const controller = new AbortController();
      sttAbort = controller;
      try {
        const form = new FormData();
        const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
        form.append("file", blob, `rekaman.${ext}`);
        const res = await fetch("/api/stt", { method: "POST", body: form, signal: controller.signal });
        const data = await res.json().catch(() => ({}));
        if (sttAbort === controller) sttAbort = null;
        if (myReq !== reqId) return;
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (data.text) sendMessage(data.text);
        else {
          setState("idle");
          notify("Aku belum bisa menangkap ucapanmu. Coba lagi ya.");
        }
      } catch (err) {
        if (sttAbort === controller) sttAbort = null;
        if (myReq !== reqId || err?.name === "AbortError") return;
        console.error(err);
        setState("idle");
        notify("Gagal mengenali suara. Coba lagi atau ketik pesanmu ya.");
      }
    };

    recorder.start();
    setState("listening");
  }

  // ---------- Event ----------
  composer.addEventListener("submit", (e) => {
    e.preventDefault();
    if (state === "listening") stopListening({ send: false });
    sendMessage(textInput.value);
  });

  micBtn.addEventListener("click", startListening);

  stopBtn.addEventListener("click", () => {
    stopAira();
    textInput.focus({ preventScroll: true });
  });

  voiceToggle.addEventListener("click", () => {
    voiceEnabled = !voiceEnabled;
    localStorage.setItem(VOICE_KEY, voiceEnabled ? "1" : "0");
    syncVoiceToggle();
    if (!voiceEnabled) {
      stopSpeaking();
      if (state === "speaking" || (state === "thinking" && !busy)) setState("idle");
    } else {
      ensureAudioGraph();
    }
  });

  resetBtn.addEventListener("click", () => {
    stopListening({ send: false });
    stopAira();
    textInput.value = "";
    clearNotice();
    sessionId = generateId();
    localStorage.setItem(SESSION_KEY, sessionId);
    messagesEl.textContent = "";
    addMessage("assistant", GREETING);
    textInput.focus();
  });

  function syncVoiceToggle() {
    voiceToggle.setAttribute("aria-pressed", String(voiceEnabled));
    voiceToggle.title = `Suara Aira: ${voiceEnabled ? "aktif" : "mati"}`;
  }

  // ---------- Init ----------
  if (!SpeechRecognitionCtor && !canRecordAudio) micBtn.hidden = true;
  if ("speechSynthesis" in window) speechSynthesis.getVoices(); // pancing pemuatan daftar suara
  syncVoiceToggle();
  setState("idle");
  loadHistory();
})();
