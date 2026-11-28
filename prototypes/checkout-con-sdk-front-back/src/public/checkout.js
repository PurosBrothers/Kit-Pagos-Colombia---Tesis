// El script de la tienda «La Bodega de Chapinero» (punto 116 del architecture-log.md). No conoce
// ninguna pasarela: lo único de pagos que usa es `tokenizeCard()`, que pone el módulo de pagos
// en /payments/client.js.

const CART_KEY = "kit-pagos-prototipo-b:cart";
const MAX_QUANTITY = 9;
const POLL_INTERVAL_MS = 2500;
const POLL_ATTEMPTS = 8;

const message = document.getElementById("message");

function show(text) {
  if (message) message.textContent = text;
}

// La traza del navegador, en la consola (F12) con [tienda B]: cada llamada de la página a la tienda
// y la tokenización, que sale del navegador directo a la pasarela. Nunca registra el cuerpo de la
// petición, que lleva la tarjeta, ni una llave completa.
const KEY_PATTERNS = [
  [/\b(pub|prv)_(test|prod|stagtest)_[A-Za-z0-9]+/g, "$1_$2_…"],
  [/\b(APP_USR|TEST)-[A-Za-z0-9-]+/g, "$1-…"],
];

function traceLine(...parts) {
  console.info("[tienda B]", ...parts);
}

const MONITOR_LOGS_KEY = "kit-pagos-prototipo-b:monitor-logs";
const MONITOR_STAGES_KEY = "kit-pagos-prototipo-b:monitor-stages";
const MONITOR_FLOW_KEY = "kit-pagos-prototipo-b:monitor-flow";
const MONITOR_ENV_KEY = "kit-pagos-prototipo-b:monitor-env";
const MONITOR_OPEN_KEY = "kit-pagos-prototipo-b:monitor-open";
const MONITOR_PAUSE_KEY = "kit-pagos-prototipo-b:monitor-pause";
const MONITOR_MAX_LOGS = 40;
const STAGE_DEFAULTS = {
  front: { text: "En espera", meta: "Carrito y método" },
  browser: { text: "Tokenización", meta: "KitPagosBrowser" },
  backend: { text: "KitPagos", meta: "Dominio canónico" },
  sandbox: { text: "HTTP externo", meta: "Respuesta nativa" },
  response: { text: "Normalizada", meta: "Nativo ➔ Tienda" },
};
const CONNECTOR_DEFAULTS = {
  "front-browser": { state: "idle", text: "Datos en navegador" },
  "browser-backend": { state: "idle", text: "Solo token / método" },
  "backend-sandbox": { state: "idle", text: "Envío HTTP firmado" },
  "sandbox-response": { state: "idle", text: "Normalización SDK" },
};
const FLOW_CARDS_DEFAULT = {
  sent: {
    state: "idle",
    security: "Esperando inicio de pago…",
    operation: "createPayment() / getPaymentStatus()",
    endpoint: "Sin petición saliente aún",
  },
  received: {
    state: "idle",
    http: "En espera de respuesta…",
    native: "—",
    raw: "—",
  },
  action: {
    state: "idle",
    translation: "Pendiente de normalizar",
    outcomeStatus: "",
    outcomeLabel: "En espera",
    next: "Oprime «Pagar» para iniciar",
  },
};
const TAG_BY_STAGE = {
  front: "FRONT",
  browser: "SDK-BROWSER→PASARELA",
  backend: "SDK-BACK",
  sandbox: "PASARELA",
  response: "RESPUESTA",
  error: "ERROR",
};

function readSessionJson(key, fallback) {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeSessionJson(key, value) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignora restricciones del navegador (p. ej. modo incógnito estricto).
  }
}

function formatLogTime(iso) {
  const date = iso ? new Date(iso) : new Date();
  return Number.isNaN(date.getTime()) ? "--:--:--" : date.toTimeString().slice(0, 8);
}

function statusPillTone(status) {
  if (status === "APPROVED") return "ok";
  if (status === "PENDING" || status === "REDIRECT_REQUIRED") return "warn";
  if (status === "DECLINED" || status === "ERROR") return "error";
  return "idle";
}

function appendHighlightedText(container, text) {
  const tokens = /\b(APPROVED|PENDING|DECLINED|ERROR|REDIRECT_REQUIRED|TRANSACTION)\b/g;
  let lastIndex = 0;
  let match;
  while ((match = tokens.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token === "TRANSACTION") {
      const pill = document.createElement("span");
      pill.className = "sdk-status-pill sdk-status-pill--idle";
      pill.textContent = token;
      container.appendChild(pill);
    } else {
      const pill = document.createElement("span");
      pill.className = `sdk-status-pill sdk-status-pill--${statusPillTone(token)}`;
      pill.textContent = token;
      container.appendChild(pill);
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function defaultFlowState() {
  return {
    connectors: structuredCloneFallback(CONNECTOR_DEFAULTS),
    cards: structuredCloneFallback(FLOW_CARDS_DEFAULT),
  };
}

function structuredCloneFallback(value) {
  return JSON.parse(JSON.stringify(value));
}

function createMonitor() {
  const root = document.getElementById("sdk-monitor");
  const body = document.getElementById("sdk-monitor-body");
  const toggleBtn = document.getElementById("monitor-toggle");
  const collapseBtn = document.getElementById("monitor-collapse");
  const clearBtn = document.getElementById("monitor-clear");
  const pauseInput = document.getElementById("monitor-pause");
  const continueBar = document.getElementById("monitor-continue-bar");
  const continueText = document.getElementById("monitor-continue-text");
  const continueBtn = document.getElementById("monitor-continue-btn");
  const logList = document.getElementById("monitor-log");
  const logCount = document.getElementById("monitor-log-count");
  const envBadge = root ? root.querySelector(".sdk-monitor__env") : null;
  const emptyHint = document.getElementById("monitor-empty");

  let logs = readSessionJson(MONITOR_LOGS_KEY, []);
  if (!Array.isArray(logs)) logs = [];
  let stages = readSessionJson(MONITOR_STAGES_KEY, {});
  if (!stages || typeof stages !== "object") stages = {};
  let flow = readSessionJson(MONITOR_FLOW_KEY, defaultFlowState());
  if (!flow || typeof flow !== "object" || !flow.connectors || !flow.cards) {
    flow = defaultFlowState();
  }
  let envMode = readSessionJson(MONITOR_ENV_KEY, null);
  let isOpen = readSessionJson(MONITOR_OPEN_KEY, false) === true;
  let paused = readSessionJson(MONITOR_PAUSE_KEY, false) === true;
  let pendingContinue;

  function renderOpenState() {
    if (!root || !body) return;
    root.dataset.collapsed = isOpen ? "false" : "true";
    document.body.dataset.monitorOpen = isOpen ? "true" : "false";
    body.hidden = !isOpen;
    if (toggleBtn) toggleBtn.setAttribute("aria-expanded", String(isOpen));
    if (collapseBtn) {
      collapseBtn.setAttribute("aria-expanded", String(isOpen));
      collapseBtn.textContent = isOpen ? "Minimizar" : "Expandir";
    }
  }

  function renderStages() {
    if (!root) return;
    for (const stageEl of root.querySelectorAll(".sdk-stage")) {
      const id = stageEl.dataset.stage;
      const defaults = STAGE_DEFAULTS[id] || { text: "", meta: "" };
      const saved = stages[id] || { state: "idle", text: defaults.text, meta: defaults.meta };
      stageEl.dataset.state = saved.state || "idle";
      const statusEl = stageEl.querySelector(".sdk-stage__status");
      if (statusEl) statusEl.textContent = saved.text || defaults.text;
      const metaEl = stageEl.querySelector(".sdk-stage__meta");
      if (metaEl) metaEl.textContent = saved.meta ?? defaults.meta;
    }
  }

  function renderFlow() {
    if (!root) return;
    for (const connEl of root.querySelectorAll(".sdk-connector")) {
      const id = connEl.dataset.connector;
      const saved = (flow.connectors && flow.connectors[id]) || CONNECTOR_DEFAULTS[id] || { state: "idle", text: "" };
      connEl.dataset.state = saved.state || "idle";
      const packetEl = connEl.querySelector("[data-packet]");
      if (packetEl) packetEl.textContent = saved.text || "";
    }
    for (const cardName of ["sent", "received", "action"]) {
      const cardEl = root.querySelector(`[data-flow-card="${cardName}"]`);
      if (!cardEl) continue;
      const data = { ...(FLOW_CARDS_DEFAULT[cardName] || {}), ...((flow.cards && flow.cards[cardName]) || {}) };
      cardEl.dataset.state = data.state || "idle";
      for (const fieldEl of cardEl.querySelectorAll("[data-flow-field]")) {
        const key = fieldEl.dataset.flowField;
        if (cardName === "action" && key === "outcome") {
          const pill = document.createElement("span");
          const tone = data.outcomeStatus ? statusPillTone(data.outcomeStatus) : data.state || "idle";
          pill.className = `sdk-status-pill sdk-status-pill--${tone}`;
          pill.textContent = data.outcomeStatus || data.outcomeLabel || "En espera";
          fieldEl.replaceChildren(pill);
        } else {
          fieldEl.textContent = data[key] ?? "—";
        }
      }
    }
  }

  function buildLogItem(entry) {
    const item = document.createElement("li");
    item.className = "sdk-log__item";
    if (entry.level === "ok" || entry.level === "warn" || entry.level === "error") {
      item.classList.add(`sdk-log__item--${entry.level}`);
    }

    const time = document.createElement("span");
    time.className = "sdk-log__time";
    time.textContent = formatLogTime(entry.at);

    const tag = document.createElement("span");
    let tagStyle = entry.stage || "front";
    if (entry.level === "error") tagStyle = "error";
    else if (entry.stage === "response" && entry.level === "ok") tagStyle = "ok";
    else if (entry.stage === "response" && entry.level === "warn") tagStyle = "warn";
    tag.className = `sdk-log__tag sdk-log__tag--${tagStyle}`;
    tag.textContent = `[${entry.tag || TAG_BY_STAGE[entry.stage] || "SDK"}]`;

    const label = document.createElement("span");
    label.className = "sdk-log__label";
    label.textContent = entry.label || "";

    const detail = document.createElement("span");
    detail.className = "sdk-log__detail";
    if (entry.detail) {
      detail.appendChild(document.createTextNode("· "));
      appendHighlightedText(detail, entry.detail);
    }

    item.append(time, tag, label, detail);

    if (typeof entry.durationMs === "number") {
      const ms = document.createElement("span");
      ms.className = "sdk-log__ms";
      ms.textContent = `${Math.round(entry.durationMs)} ms`;
      item.append(ms);
    }
    return item;
  }

  function renderLogs() {
    if (logCount) logCount.textContent = String(logs.length);
    if (!logList) return;
    if (emptyHint) emptyHint.hidden = logs.length > 0;
    logList.replaceChildren(...logs.map(buildLogItem));
    logList.scrollTop = logList.scrollHeight;
  }

  function open() {
    isOpen = true;
    writeSessionJson(MONITOR_OPEN_KEY, true);
    renderOpenState();
  }

  function setExpanded(next) {
    isOpen = Boolean(next);
    writeSessionJson(MONITOR_OPEN_KEY, isOpen);
    renderOpenState();
  }

  function setStage(stage, state, text, meta) {
    const defaults = STAGE_DEFAULTS[stage] || { text: "", meta: "" };
    const prev = stages[stage] || {};
    stages[stage] = {
      state,
      text: text ?? defaults.text ?? "",
      meta: meta ?? prev.meta ?? defaults.meta ?? "",
    };
    writeSessionJson(MONITOR_STAGES_KEY, stages);
    renderStages();
  }

  function setConnector(connectorId, state, text) {
    if (!flow.connectors) flow.connectors = structuredCloneFallback(CONNECTOR_DEFAULTS);
    const defaults = CONNECTOR_DEFAULTS[connectorId] || { state: "idle", text: "" };
    const prev = flow.connectors[connectorId] || defaults;
    flow.connectors[connectorId] = {
      state: state ?? prev.state,
      text: text ?? prev.text,
    };
    writeSessionJson(MONITOR_FLOW_KEY, flow);
    renderFlow();
  }

  function setFlowCard(cardName, patch) {
    if (!flow.cards) flow.cards = structuredCloneFallback(FLOW_CARDS_DEFAULT);
    flow.cards[cardName] = {
      ...(FLOW_CARDS_DEFAULT[cardName] || {}),
      ...(flow.cards[cardName] || {}),
      ...patch,
    };
    writeSessionJson(MONITOR_FLOW_KEY, flow);
    renderFlow();
  }

  function renderEnvBadge() {
    if (!envBadge) return;
    const savedEndpoint = flow?.cards?.sent?.endpoint || "";
    const effective =
      envMode ||
      (savedEndpoint.includes("/v1/sim/") || savedEndpoint.includes("localhost:3000") ? "simulator" : null);
    if (!effective) return;
    envBadge.textContent = effective === "simulator" ? "Simulador local" : "Sandbox real";
  }

  function setEnvironmentBadge(mode) {
    if (!mode) return;
    envMode = mode;
    writeSessionJson(MONITOR_ENV_KEY, envMode);
    renderEnvBadge();
  }

  function resetStages() {
    stages = {};
    flow = defaultFlowState();
    writeSessionJson(MONITOR_STAGES_KEY, stages);
    writeSessionJson(MONITOR_FLOW_KEY, flow);
    renderStages();
    renderFlow();
  }

  function log(entry) {
    logs.push({
      at: entry.at || new Date().toISOString(),
      stage: entry.stage || "front",
      level: entry.level || "info",
      tag: entry.tag,
      label: entry.label,
      detail: entry.detail,
      durationMs: entry.durationMs,
    });
    if (logs.length > MONITOR_MAX_LOGS) {
      logs = logs.slice(-MONITOR_MAX_LOGS);
    }
    writeSessionJson(MONITOR_LOGS_KEY, logs);
    renderLogs();
  }

  function appendBackendTrace(steps) {
    if (!Array.isArray(steps) || steps.length === 0) return;
    let sawSandbox = false;
    for (const step of steps) {
      if (step.stage === "sandbox") sawSandbox = true;
      log({
        at: step.at,
        stage: step.stage,
        level: step.level,
        label: step.label,
        detail: step.detail,
        durationMs: step.durationMs,
      });

      const stageState = step.level === "info" ? "ok" : step.level;

      if (step.stage === "backend") {
        const isQuery = (step.label || "").includes("getPaymentStatus");
        setStage("backend", stageState, step.label, step.detail);
        setConnector(
          "browser-backend",
          "ok",
          isQuery ? "GET /api/orders/:id" : "POST /api/orders (solo token)",
        );
        setFlowCard("sent", {
          state: "active",
          security: step.detail || "Datos validados por el comercio",
          operation: step.label || "KitPagos",
        });
        continue;
      }

      if (step.stage === "sandbox") {
        const msText = typeof step.durationMs === "number" ? `${Math.round(step.durationMs)} ms` : "";
        if ((step.label || "").includes("/v1/sim/") || (step.label || "").includes("localhost:3000")) {
          setEnvironmentBadge("simulator");
        } else {
          setEnvironmentBadge("sandbox");
        }
        const nativeMatch = (step.detail || "").match(/nativo\s+([A-Za-z0-9_.:-]+)/i);
        const nativeVal = nativeMatch ? nativeMatch[1] : "—";
        const httpPart = (step.detail || "").split("·")[0].trim();
        setStage(
          "sandbox",
          stageState,
          `${httpPart}${nativeVal !== "—" ? ` · ${nativeVal}` : ""}`,
          [step.label, msText].filter(Boolean).join(" · "),
        );
        setConnector("backend-sandbox", stageState, step.label || "HTTP a pasarela");
        setConnector("sandbox-response", "active", "Traduciendo contrato…");
        setFlowCard("sent", { state: stageState, endpoint: step.label || "Petición externa" });
        setFlowCard("received", {
          state: stageState,
          http: [httpPart, msText].filter(Boolean).join(" · "),
          native: nativeVal,
          raw: `${step.label} → ${step.detail}`,
        });
        continue;
      }

      if (step.stage === "response") {
        const combined = `${step.label || ""} ${step.detail || ""}`;
        const isRedirect = combined.includes("REDIRECT_REQUIRED");
        const statusMatch = combined.match(/\b(APPROVED|DECLINED|PENDING|ERROR)\b/);
        const canonicalStatus = statusMatch
          ? statusMatch[1]
          : isRedirect
            ? "PENDING"
            : step.level === "error"
              ? "ERROR"
              : step.level === "warn"
                ? "PENDING"
                : "APPROVED";
        const outcomeState =
          canonicalStatus === "APPROVED" ? "ok" : canonicalStatus === "PENDING" ? "warn" : "error";
        const nativeMatch = (step.detail || "").match(/nativo\s+([^\s·)]+)/i);
        const nativeStatus = nativeMatch
          ? nativeMatch[1]
          : isRedirect
            ? "redirect"
            : canonicalStatus === "ERROR"
              ? "fallo técnico"
              : canonicalStatus;
        const txMatch = (step.detail || "").match(/\btx\s+([^\s·]+)/i);
        const nodeText = isRedirect
          ? "PENDING · Redirección"
          : `${canonicalStatus}${txMatch ? ` · ${txMatch[1]}` : ""}`;
        const nodeMeta = isRedirect
          ? "REDIRECT_REQUIRED"
          : `Nativo: ${nativeStatus} ➔ ${canonicalStatus}`;

        setStage("response", outcomeState, nodeText, nodeMeta);
        setConnector("sandbox-response", outcomeState, `${nativeStatus} ➔ ${canonicalStatus}`);
        if (!flow.cards?.received?.native || flow.cards.received.native === "—") {
          setFlowCard("received", {
            state: outcomeState,
            native: nativeStatus,
            raw: step.detail || step.label || "Respuesta del adaptador",
          });
        }
        let nextAction = "Flujo completado por el SDK.";
        if (isRedirect) {
          nextAction = "El SDK devolvió REDIRECT_REQUIRED; la tienda redirige sin acoplarse a la pasarela.";
        } else if (canonicalStatus === "APPROVED") {
          nextAction = "Pago confirmado en estado canónico APPROVED (verde).";
        } else if (canonicalStatus === "PENDING") {
          nextAction = "Pago en proceso (PENDING); la tienda consultará getPaymentStatus() hasta confirmar.";
        } else if (canonicalStatus === "DECLINED") {
          nextAction = "Rechazo normalizado con categoría y código; el carrito sigue intacto para reintentar.";
        } else {
          nextAction = "Fallo técnico encapsulado en KitPagosError (HTTP 502) sin exponer secretos.";
        }
        setFlowCard("action", {
          state: outcomeState,
          translation: isRedirect
            ? "REDIRECT_REQUIRED (acción fuera de la tienda)"
            : `Nativo «${nativeStatus}» ➔ SDK «${canonicalStatus}»`,
          outcomeStatus: canonicalStatus,
          outcomeLabel: canonicalStatus,
          next: nextAction,
        });
      }
    }
    if (!sawSandbox && (!stages.sandbox || stages.sandbox.state === "active")) {
      setStage("sandbox", "idle", "Sin llamada externa", "Simulado / local");
      setConnector("backend-sandbox", "idle", "Sin llamada externa");
    }
  }

  function clear() {
    logs = [];
    stages = {};
    flow = defaultFlowState();
    writeSessionJson(MONITOR_LOGS_KEY, logs);
    writeSessionJson(MONITOR_STAGES_KEY, stages);
    writeSessionJson(MONITOR_FLOW_KEY, flow);
    if (pendingContinue) {
      const resolve = pendingContinue;
      pendingContinue = undefined;
      if (continueBar) continueBar.hidden = true;
      resolve();
    }
    renderStages();
    renderFlow();
    renderLogs();
  }

  function waitForContinue(label) {
    if (!continueBar || !continueBtn) return Promise.resolve();
    open();
    if (continueText) continueText.textContent = label || "Paso completado. Listo para continuar.";
    continueBar.hidden = false;
    return new Promise((resolve) => {
      pendingContinue = resolve;
      continueBtn.onclick = () => {
        continueBar.hidden = true;
        pendingContinue = undefined;
        resolve();
      };
    });
  }

  if (pauseInput) {
    pauseInput.checked = paused;
    pauseInput.addEventListener("change", () => {
      paused = pauseInput.checked;
      writeSessionJson(MONITOR_PAUSE_KEY, paused);
      if (!paused && pendingContinue) {
        if (continueBar) continueBar.hidden = true;
        const resolve = pendingContinue;
        pendingContinue = undefined;
        resolve();
      }
    });
  }
  toggleBtn?.addEventListener("click", () => setExpanded(!isOpen));
  collapseBtn?.addEventListener("click", () => setExpanded(!isOpen));
  clearBtn?.addEventListener("click", clear);

  renderOpenState();
  renderEnvBadge();
  renderStages();
  renderFlow();
  renderLogs();

  return {
    open,
    setStage,
    setConnector,
    setFlowCard,
    setEnvironmentBadge,
    resetStages,
    log,
    appendBackendTrace,
    shouldPause: () => paused,
    waitForContinue,
  };
}

const monitor = createMonitor();

/** El sentido de la llamada y su ruta, sin la query y con las llaves tapadas. */
function describeCall(method, url) {
  const parsed = new URL(url, window.location.href);
  const sameOrigin = parsed.origin === window.location.origin;
  const shown = sameOrigin ? parsed.pathname : `${parsed.host}${parsed.pathname}`;
  const masked = KEY_PATTERNS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), shown);
  return sameOrigin
    ? `navegador → tienda    ${method} ${masked}`
    : `navegador → pasarela  ${method} ${masked} (directo, sin pasar por la tienda)`;
}

function maskToken(id) {
  return typeof id === "string" && id.length > 10 ? `${id.slice(0, 8)}…` : id;
}

/** Lo que vale la pena ver de una respuesta: la orden, los bancos, el token o el estado. */
function summarize(body) {
  if (!body || typeof body !== "object") return "";
  if (body.order) {
    return `orden ${body.order.id} ${body.order.status}${body.redirectUrl ? " · redirige al banco" : ""}${body.error ? ` · ${body.error}` : ""}`;
  }
  if (Array.isArray(body.banks)) return `${body.banks.length} bancos`;
  if (body.publicKey) return "configuración pública del módulo de pagos";
  if (body.error) return typeof body.error === "string" ? body.error : JSON.stringify(body.error).slice(0, 120);
  const id = body.data?.id ?? body.id;
  const status = body.data?.status ?? body.status;
  if (id) return `id ${maskToken(id)}${status ? ` · ${status}` : ""}`;
  return "";
}

const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method || "GET").toUpperCase();
  const parsed = new URL(url, window.location.href);
  const sameOrigin = parsed.origin === window.location.origin;
  const shownTarget = KEY_PATTERNS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    `${parsed.host}${parsed.pathname}`,
  );
  const started = performance.now();
  try {
    const response = await nativeFetch(input, init);
    const body = await response.clone().json().catch(() => undefined);
    const summary = summarize(body);
    const durationMs = Math.round(performance.now() - started);
    traceLine(`${describeCall(method, url)} → ${response.status}${summary ? ` · ${summary}` : ""} · ${durationMs} ms`);
    if (!sameOrigin) {
      monitor.log({
        stage: "browser",
        level: response.ok ? "ok" : "error",
        tag: "SDK-BROWSER→PASARELA",
        label: `${method} ${shownTarget}`,
        detail: `HTTP ${response.status}${summary ? ` · ${summary}` : ""} · directo sin pasar por la tienda`,
        durationMs,
      });
    }
    return response;
  } catch (error) {
    const durationMs = Math.round(performance.now() - started);
    traceLine(`${describeCall(method, url)} → sin respuesta: ${error.message}`);
    if (!sameOrigin) {
      monitor.log({
        stage: "browser",
        level: "error",
        tag: "SDK-BROWSER→PASARELA",
        label: `${method} ${shownTarget}`,
        detail: `Error de red: ${error.message}`,
        durationMs,
      });
    }
    throw error;
  }
};

const pesos = new Intl.NumberFormat("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 0 });

async function readJson(response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `La tienda respondió ${response.status}`);
  return body;
}

function value(id) {
  return document.getElementById(id).value.trim();
}

function loadCart() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CART_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveCart(cart) {
  if (Object.keys(cart).length === 0) localStorage.removeItem(CART_KEY);
  else localStorage.setItem(CART_KEY, JSON.stringify(cart));
}

function cartCount(cart) {
  return Object.values(cart).reduce((count, quantity) => count + quantity, 0);
}

function renderCount(cart) {
  const badge = document.getElementById("cart-count");
  if (badge) badge.textContent = String(cartCount(cart));
}

function setUpStore(form) {
  const catalog = JSON.parse(document.getElementById("catalog-data").textContent);
  const byId = new Map(catalog.map((product) => [product.id, product]));
  let cart = Object.fromEntries(
    Object.entries(loadCart()).filter(([id, quantity]) => byId.has(id) && Number.isInteger(quantity) && quantity > 0),
  );

  const lines = document.getElementById("cart-lines");
  const payButton = document.getElementById("pay-button");

  function setQuantity(id, quantity) {
    const next = { ...cart };
    const clamped = Math.min(MAX_QUANTITY, Math.max(0, quantity));
    if (clamped === 0) delete next[id];
    else next[id] = clamped;
    cart = next;
    saveCart(cart);
    render();
  }

  function lineItem(product, quantity) {
    const item = document.createElement("li");
    item.className = "line";
    const name = document.createElement("span");
    name.className = "line__name";
    name.textContent = product.title;
    const price = document.createElement("span");
    price.className = "line__price";
    price.textContent = pesos.format(product.priceInPesos * quantity);
    const detail = document.createElement("span");
    detail.className = "line__detail";
    detail.textContent = `${pesos.format(product.priceInPesos)} c/u`;
    const stepper = document.createElement("span");
    stepper.className = "stepper";
    const less = document.createElement("button");
    less.type = "button";
    less.textContent = "−";
    less.setAttribute("aria-label", `Quitar un ${product.title}`);
    less.addEventListener("click", () => setQuantity(product.id, quantity - 1));
    const count = document.createElement("span");
    count.textContent = String(quantity);
    const more = document.createElement("button");
    more.type = "button";
    more.textContent = "+";
    more.setAttribute("aria-label", `Agregar un ${product.title}`);
    more.disabled = quantity >= MAX_QUANTITY;
    more.addEventListener("click", () => setQuantity(product.id, quantity + 1));
    stepper.append(less, count, more);
    item.append(name, price, detail, stepper);
    return item;
  }

  function render() {
    const entries = catalog.filter((product) => cart[product.id] > 0);
    const total = entries.reduce((sum, product) => sum + product.priceInPesos * cart[product.id], 0);
    lines.replaceChildren(...entries.map((product) => lineItem(product, cart[product.id])));
    document.getElementById("cart-empty").hidden = entries.length > 0;
    document.getElementById("cart-totals").hidden = entries.length === 0;
    document.getElementById("subtotal").textContent = pesos.format(total);
    document.getElementById("total").textContent = pesos.format(total);
    form.hidden = entries.length === 0;
    payButton.textContent = `Pagar ${pesos.format(total)}`;
    for (const button of document.querySelectorAll(".add")) {
      const inCart = (cart[button.dataset.productId] ?? 0) > 0;
      button.classList.toggle("add--in-cart", inCart);
      button.textContent = inCart ? "Agregar otro" : "Agregar al pedido";
    }
    renderCount(cart);
  }

  for (const button of document.querySelectorAll(".add")) {
    button.addEventListener("click", () => setQuantity(button.dataset.productId, (cart[button.dataset.productId] ?? 0) + 1));
  }

  const cardFields = document.getElementById("card-fields");
  const hostedCard = document.getElementById("hosted-card");
  const pseFields = document.getElementById("pse-fields");
  const gatewaySelect = document.getElementById("gateway");
  const simulatorScenariosBox = document.getElementById("simulator-scenarios");
  const simulatorScenarioSelect = document.getElementById("simulatorScenario");
  const simulatorScenarioHint = document.getElementById("simulator-scenario-hint");
  const QUERY_SCENARIO_AMOUNTS = {
    QUERY_FLAPPING: 10602,
    QUERY_SERVER_ERROR: 10600,
  };
  const SCENARIO_HINTS = {
    APPROVED: "Procesa el pago normalmente y resuelve en APPROVED.",
    DECLINED: "Simula rechazo de negocio del emisor: el SDK devuelve DECLINED (HTTP 201 en tienda, sin reintentar).",
    PENDING: "Deja el cobro permanentemente en PENDING sin acreditarse al consultar.",
    EXPIRED: "Simula transacción expirada (EXPIRED); el comercio conserva el estado nativo para auditoría.",
    SERVER_ERROR: "La pasarela responde HTTP 500 al crear el cobro; el SDK lanza KitPagosError sin reintentar para no cobrar doble.",
    BAD_GATEWAY: "La pasarela responde HTTP 502 al crear el cobro; la tienda registra el fallo técnico.",
    SERVICE_UNAVAILABLE: "La pasarela responde HTTP 503 al crear el cobro; el SDK encapsula la indisponibilidad.",
    TIMEOUT: "La pasarela responde HTTP 504 (GATEWAY_TIMEOUT) de inmediato.",
    RATE_LIMIT: "La pasarela responde HTTP 429 (RATE_LIMIT_EXCEEDED).",
    NETWORK_ERROR: "El simulador corta el socket TCP abruptamente (CONNECTION_FAILED).",
    MALFORMED_JSON: "La pasarela devuelve HTTP 200 con JSON truncado; el SDK detecta MALFORMED_RESPONSE.",
    MALFORMED_BODY: "La pasarela devuelve HTTP 200 sin los campos mínimos; el normalizador rechaza el contrato roto.",
    HTML_ERROR: "Un proxy devuelve HTML 502 en lugar de JSON; prueba que el SDK no asume JSON en errores.",
    QUERY_FLAPPING: "Crea el cobro y en la consulta de estado falla 2 veces con 503 antes de responder 200 OK: verás al RetryHandler recuperarse solo.",
    QUERY_SERVER_ERROR: "Crea el cobro y en la consulta de estado responde siempre 500 hasta agotar los reintentos del SDK (MAX_RETRIES_EXCEEDED).",
  };
  // Los bancos de PSE son de cada pasarela: se piden una vez por pasarela.
  const banksByGateway = new Map();
  const configsByGateway = new Map();
  const DEFAULT_TEST_CARD = {
    number: "4242 4242 4242 4242",
    expMonth: "12",
    expYear: "30",
    cvc: "123",
    holder: "PEDRO PEREZ",
  };
  /* test-cards:start */
  const TEST_CARDS = {
    mercadopago: {
      number: "4013 5406 8274 6260",
      expMonth: "11",
      expYear: "30",
      cvc: "123",
      holder: "APRO Ruiz",
    },
  };
  /* test-cards:end */
  let lastCardGateway = null;

  function updateCardFieldsForGateway(gatewayId) {
    const card = TEST_CARDS[String(gatewayId).toLowerCase()] ?? DEFAULT_TEST_CARD;
    document.getElementById("cardNumber").value = card.number;
    document.getElementById("expMonth").value = card.expMonth;
    document.getElementById("expYear").value = card.expYear;
    document.getElementById("cvc").value = card.cvc;
    document.getElementById("cardHolder").value = card.holder;
  }

  function selectedGateway() {
    const option = gatewaySelect.selectedOptions[0];
    return { id: gatewaySelect.value, name: option?.textContent ?? "", cardCapture: option?.dataset.cardCapture };
  }

  function selectedMethod() {
    return form.querySelector("input[name=method]:checked").value;
  }

  async function loadPseBanks(gatewayId) {
    const select = document.getElementById("bankCode");
    select.replaceChildren(new Option("Cargando bancos…", ""));
    payButton.disabled = true;
    try {
      if (!banksByGateway.has(gatewayId)) {
        const { banks } = await readJson(await fetch(`/api/pse-banks?gateway=${encodeURIComponent(gatewayId)}`));
        banksByGateway.set(gatewayId, banks);
      }
      if (gatewaySelect.value !== gatewayId) return;
      select.replaceChildren(...banksByGateway.get(gatewayId).map((bank) => new Option(bank.name, bank.code)));
      payButton.disabled = false;
    } catch (error) {
      show(`No se pudo cargar la lista de bancos: ${error.message}`);
    }
  }

  function updateScenarioHint() {
    if (!simulatorScenarioHint || !simulatorScenarioSelect) return;
    simulatorScenarioHint.textContent = SCENARIO_HINTS[simulatorScenarioSelect.value] || SCENARIO_HINTS.APPROVED;
  }

  function selectedSimulatorScenario() {
    if (!simulatorScenariosBox || simulatorScenariosBox.hidden || !simulatorScenarioSelect) return undefined;
    const raw = simulatorScenarioSelect.value;
    return raw && raw !== "APPROVED" ? raw : undefined;
  }

  async function syncGatewayConfig(gatewayId) {
    if (!gatewayId) return undefined;
    try {
      if (!configsByGateway.has(gatewayId)) {
        const cfg = await readJson(await fetch(`/api/payments/config?gateway=${encodeURIComponent(gatewayId)}`));
        configsByGateway.set(gatewayId, cfg);
      }
      const config = configsByGateway.get(gatewayId);
      if (gatewaySelect.value === gatewayId && config) {
        if (config.environment) monitor.setEnvironmentBadge(config.environment);
        if (simulatorScenariosBox) {
          simulatorScenariosBox.hidden = config.environment !== "simulator";
          updateScenarioHint();
        }
      }
      return config;
    } catch {
      return undefined;
    }
  }

  /** Lo que se ve depende del medio y de la pasarela: hay pasarelas que reciben la tarjeta en su página. */
  function showMethod() {
    show("");
    const isPse = selectedMethod() === "PSE";
    const gateway = selectedGateway();
    syncGatewayConfig(gateway.id);
    const hosted = gateway.cardCapture === "HOSTED_PAGE";
    cardFields.hidden = isPse || hosted;
    hostedCard.hidden = isPse || !hosted;
    pseFields.hidden = !isPse;
    if (isPse) {
      loadPseBanks(gatewaySelect.value);
    } else {
      payButton.disabled = false;
      if (!hosted && gateway.id !== lastCardGateway) {
        updateCardFieldsForGateway(gateway.id);
        lastCardGateway = gateway.id;
      }
    }
  }

  form.addEventListener("change", (event) => {
    if (event.target.name === "method" || event.target.name === "gateway") showMethod();
    if (event.target.name === "simulatorScenario") updateScenarioHint();
  });

  form.addEventListener("input", () => {
    document.getElementById("buyer-summary").textContent = `${value("fullName")} · ${value("email")}`;
  });

  function cartTotal() {
    return catalog.reduce((sum, product) => sum + product.priceInPesos * (cart[product.id] ?? 0), 0);
  }

  async function cardMethod(gateway) {
    const installments = Number(value("installments")) || 1;
    if (gateway.cardCapture === "HOSTED_PAGE") {
      traceLine(`tarjeta: ${gateway.name} la recibe en su propia página; la tienda no la ve`);
      return { type: "CARD", installments };
    }
    traceLine("tarjeta: el módulo de pagos la tokeniza en el navegador; al servidor de la tienda solo llega el token");
    const config = await syncGatewayConfig(gateway.id) ?? await readJson(await fetch(`/api/payments/config?gateway=${encodeURIComponent(gateway.id)}`));
    const scenario = config?.environment === "simulator" ? selectedSimulatorScenario() : undefined;
    const tokenAmount = (scenario && QUERY_SCENARIO_AMOUNTS[scenario]) || cartTotal();
    const { tokenizeCard } = await import("/payments/client.js");
    const cardToken = await tokenizeCard(
      {
        number: value("cardNumber").replace(/\s+/g, ""),
        cvc: value("cvc"),
        expMonth: value("expMonth"),
        expYear: value("expYear"),
        cardHolder: value("cardHolder"),
        docType: value("documentType"),
        docNumber: value("documentNumber"),
      },
      // Hay pasarelas que atan el token al monto del cobro.
      { ...config, amountInPesos: String(tokenAmount) },
    );
    return { type: "CARD", cardToken, installments };
  }

  function pseMethod() {
    return { type: "PSE", bankCode: value("bankCode"), personType: value("personType") };
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    show("");
    payButton.disabled = true;
    payButton.textContent = "Procesando el pago…";
    let activeStage = "front";
    try {
      const selected = selectedMethod();
      const gateway = selectedGateway();
      const chosenScenario = selectedSimulatorScenario();
      const scenarioTag = chosenScenario ? ` · escenario ${chosenScenario}` : "";
      const bottles = cartCount(cart);
      const total = cartTotal();
      monitor.open();
      monitor.resetStages();
      monitor.setStage("front", "active", "Preparando…", "Validando datos");
      monitor.log({
        stage: "front",
        tag: "FRONT",
        label: `Iniciando pago con ${gateway.name}`,
        detail: `${bottles} ${bottles === 1 ? "botella" : "botellas"} · ${pesos.format(total)} · ${selected === "PSE" ? "PSE" : "Tarjeta"}${scenarioTag}`,
      });
      monitor.setStage(
        "front",
        "ok",
        `${pesos.format(total)} · ${gateway.name}`,
        chosenScenario
          ? `Escenario: ${chosenScenario}`
          : `${bottles} ${bottles === 1 ? "botella" : "botellas"} · ${selected === "PSE" ? "PSE" : "Tarjeta"}`,
      );
      monitor.setConnector(
        "front-browser",
        "active",
        selected === "PSE" ? "PSE (sin tarjeta)" : gateway.cardCapture === "HOSTED_PAGE" ? "Captura externa" : "Tarjeta en navegador",
      );

      traceLine(`pagar ${bottles} ${bottles === 1 ? "botella" : "botellas"} con ${selected === "PSE" ? "PSE" : "tarjeta"} por ${gateway.name}`);

      let method;
      if (selected === "PSE") {
        activeStage = "browser";
        method = pseMethod();
        monitor.setStage("browser", "ok", "PSE · sin tarjeta", `Banco ${method.bankCode}`);
        monitor.setConnector("front-browser", "ok", `Banco ${method.bankCode}`);
        monitor.setConnector("browser-backend", "active", "POST /api/orders");
        monitor.setFlowCard("sent", {
          state: "active",
          security: `PSE débito bancario · banco ${method.bankCode}`,
          operation: `KitPagos.createPayment() · ${gateway.name}`,
          endpoint: "Preparando sesión PSE…",
        });
        monitor.log({
          stage: "browser",
          tag: "FRONT",
          label: "Método PSE seleccionado",
          detail: `Banco código ${method.bankCode} (${method.personType}) · no requiere tokenización`,
        });
      } else if (gateway.cardCapture === "HOSTED_PAGE") {
        activeStage = "browser";
        method = await cardMethod(gateway);
        monitor.setStage("browser", "ok", "Página alojada", "Tarjeta fuera de tienda");
        monitor.setConnector("front-browser", "ok", "Captura externa");
        monitor.setConnector("browser-backend", "active", "POST /api/orders");
        monitor.setFlowCard("sent", {
          state: "active",
          security: "Página alojada · la tarjeta nunca toca la tienda",
          operation: `KitPagos.createPayment() · ${gateway.name}`,
          endpoint: "Preparando sesión hosted…",
        });
        monitor.log({
          stage: "browser",
          tag: "SDK-BROWSER",
          label: "Tarjeta en página alojada",
          detail: `${gateway.name} recibe la tarjeta fuera de la tienda`,
        });
      } else {
        activeStage = "browser";
        monitor.setStage("browser", "active", "Tokenizando…", "Directo navegador → pasarela");
        monitor.log({
          stage: "browser",
          tag: "SDK-BROWSER",
          label: "KitPagosBrowser.tokenizeCard()",
          detail: "Tarjeta permanece en el navegador; solicitando configuración pública",
        });
        method = await cardMethod(gateway);
        const tokenHint = maskToken(method.cardToken);
        monitor.setStage("browser", "ok", `Token ${tokenHint}`, "0 datos de tarjeta al servidor");
        monitor.setConnector("front-browser", "ok", "Directo a pasarela");
        monitor.setConnector("browser-backend", "active", `POST /api/orders (${tokenHint})`);
        monitor.setFlowCard("sent", {
          state: "active",
          security: `Token ${tokenHint} · número y CVV no salieron del navegador`,
          operation: `KitPagos.createPayment() · ${gateway.name}`,
          endpoint: "Preparando llamada HTTP…",
        });
        monitor.log({
          stage: "browser",
          level: "ok",
          tag: "SDK-BROWSER",
          label: "Tokenización completada",
          detail: `Token ${tokenHint} generado · número de tarjeta y CVV no salieron al backend`,
        });
      }

      if (monitor.shouldPause()) {
        payButton.textContent = "Pausado (Paso 1/2)…";
        await monitor.waitForContinue(
          method.type === "PSE"
            ? "Paso 1/2: Método PSE listo en navegador. Continuar para enviar orden al Backend SDK →"
            : method.cardToken
              ? `Paso 1/2: Tarjeta tokenizada (${maskToken(method.cardToken)}). Continuar para enviar solo el token al Backend SDK →`
              : "Paso 1/2: Pago en página alojada preparado. Continuar para crear sesión en Backend SDK →",
        );
        payButton.textContent = "Procesando el pago…";
      }

      activeStage = "backend";
      monitor.setStage("backend", "active", "POST /api/orders…", "Construyendo objetos de dominio");
      monitor.setStage("sandbox", "active", "Esperando…", "Llamada HTTP externa");
      monitor.setConnector("backend-sandbox", "active", "Adaptador HTTP + firma");
      monitor.setConnector("sandbox-response", "active", "Esperando respuesta");
      monitor.log({
        stage: "backend",
        tag: "FRONT→BACK",
        label: "POST /api/orders",
        detail:
          method.type === "PSE"
            ? `Envía orden PSE (banco ${method.bankCode})`
            : method.cardToken
              ? `Envía solo token ${maskToken(method.cardToken)} (cero datos sensibles de tarjeta)`
              : "Envía intención de cobro en página alojada",
      });

      const payer = {
        fullName: value("fullName"),
        email: value("email"),
        documentType: value("documentType"),
        documentNumber: value("documentNumber"),
        phone: value("phone"),
        address: {
          streetName: value("streetName"),
          streetNumber: value("streetNumber"),
          neighborhood: value("neighborhood"),
          city: value("city"),
          zipCode: value("zipCode"),
        },
      };
      const items = Object.entries(cart).map(([productId, quantity]) => ({ productId, quantity }));
      const response = await fetch("/api/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          gateway: gateway.id,
          payer,
          method,
          items,
          ...(chosenScenario ? { simulatorScenario: chosenScenario } : {}),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (Array.isArray(body.trace)) {
        monitor.appendBackendTrace(body.trace);
      }
      if (!body.order) throw new Error(body.error || `La tienda respondió ${response.status}`);
      // El carrito se queda hasta que la orden se apruebe: si el pago se rechaza, se reintenta sin armarlo otra vez.
      const destination = body.redirectUrl || `/orders/${body.order.id}`;
      const destinationLabel = body.redirectUrl
        ? `Redirigiendo a ${new URL(body.redirectUrl).host} para completar el pago…`
        : `Orden ${body.order.id} lista (${body.order.status}). Abrir detalle…`;
      const orderLevel = body.redirectUrl
        ? "warn"
        : body.order.status === "APPROVED"
          ? "ok"
          : body.order.status === "PENDING"
            ? "warn"
            : "error";
      monitor.log({
        stage: "response",
        level: orderLevel,
        tag: "TIENDA",
        label: body.redirectUrl ? "Redirección requerida" : `Orden ${body.order.id} lista (${body.order.status})`,
        detail: body.redirectUrl ? new URL(body.redirectUrl).host : `/orders/${body.order.id}`,
      });
      traceLine(body.redirectUrl ? `redirigiendo a otra página para pagar: ${new URL(body.redirectUrl).host}` : `abriendo la orden ${body.order.id}`);
      if (monitor.shouldPause()) {
        payButton.textContent = "Esperando continuar…";
        await monitor.waitForContinue(destinationLabel);
      }
      window.location.assign(destination);
    } catch (error) {
      monitor.setStage(activeStage, "error", "Error", error.message);
      monitor.setFlowCard("action", {
        state: "error",
        outcomeStatus: "ERROR",
        outcomeLabel: "ERROR",
        next: error.message || "Fallo en el flujo de pago",
      });
      monitor.log({
        stage: activeStage,
        level: "error",
        tag: "ERROR",
        label: "Fallo en el flujo de pago",
        detail: error.message,
      });
      show(`No se pudo completar el pago: ${error.message}`);
      payButton.disabled = false;
      render();
    }
  });

  render();
  showMethod();
}

async function refreshOrder(orderId) {
  const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`);
  const body = await response.json().catch(() => ({}));
  if (Array.isArray(body.trace)) {
    monitor.appendBackendTrace(body.trace);
  }
  if (!response.ok) {
    monitor.setStage("response", "error", `HTTP ${response.status}`);
    throw new Error(body.error || `La tienda respondió ${response.status}`);
  }
  monitor.setStage("front", "ok", `Orden ${orderId}`);
  return body.order.status;
}

function prepareOrderQueryMonitor(orderId, frontMeta) {
  monitor.open();
  monitor.setStage("front", "ok", `Orden ${orderId}`, frontMeta);
  monitor.setStage("browser", "idle", "No aplica", "Consulta servidor → SDK");
  monitor.setStage("backend", "active", "Consultando…", "getPaymentStatus()");
  monitor.setStage("sandbox", "active", "Esperando…", "Consulta HTTP");
  monitor.setConnector("front-browser", "idle", "Sin tarjeta");
  monitor.setConnector("browser-backend", "active", `GET /api/orders/${orderId}`);
  monitor.setConnector("backend-sandbox", "active", "Consulta HTTP");
  monitor.setConnector("sandbox-response", "active", "Esperando estado…");
}

function setUpOrderPage(button) {
  const shown = document.getElementById("order-result").dataset.status;
  const shownLevel = shown === "APPROVED" ? "ok" : shown === "PENDING" ? "warn" : "error";
  const lastNativeCell = document.querySelector(".history tbody tr:last-child td:nth-child(4)");
  const lastNative = (lastNativeCell && lastNativeCell.textContent.trim()) || shown;
  traceLine(`orden ${button.dataset.orderId}: ${shown}${shown === "PENDING" ? "; la página la consulta sola" : ""}`);
  monitor.setStage("front", "ok", `Orden ${button.dataset.orderId}`, "Página de resultado");
  monitor.setStage("response", shownLevel, shown, `Nativo: ${lastNative} ➔ ${shown}`);
  monitor.setConnector("sandbox-response", shownLevel, `${lastNative} ➔ ${shown}`);
  monitor.setFlowCard("action", {
    state: shownLevel,
    translation: `Nativo «${lastNative}» ➔ SDK «${shown}»`,
    outcomeStatus: shown,
    outcomeLabel: shown,
    next:
      shown === "APPROVED"
        ? "Orden confirmada (APPROVED); carrito limpio en la tienda."
        : shown === "PENDING"
          ? "Orden en proceso; consultando getPaymentStatus() automáticamente."
          : "Orden no aprobada; puedes revisar el motivo normalizado y reintentar.",
  });
  monitor.log({
    stage: "response",
    level: shownLevel,
    tag: "ORDEN",
    label: `Orden ${button.dataset.orderId} cargada`,
    detail: `Estado actual: ${shown} (nativo ${lastNative})`,
  });
  if (shown === "APPROVED") saveCart({});
  renderCount(loadCart());

  button.addEventListener("click", async () => {
    show("Consultando…");
    prepareOrderQueryMonitor(button.dataset.orderId, "Consulta manual");
    try {
      const nextStatus = await refreshOrder(button.dataset.orderId);
      if (monitor.shouldPause()) {
        await monitor.waitForContinue(`Consulta finalizada (${nextStatus}). Recargar orden…`);
      }
      window.location.reload();
    } catch (error) {
      show(`No se pudo consultar el estado: ${error.message}`);
    }
  });

  // Al volver del banco el pago suele seguir en proceso: se consulta solo hasta que cambie.
  if (shown !== "PENDING") return;
  let attempts = 0;
  const timer = setInterval(async () => {
    attempts += 1;
    try {
      const status = await refreshOrder(button.dataset.orderId);
      if (status !== shown) {
        clearInterval(timer);
        window.location.reload();
        return;
      }
    } catch {
      // La siguiente vuelta lo intenta otra vez; el botón queda para hacerlo a mano.
    }
    if (attempts >= POLL_ATTEMPTS) clearInterval(timer);
  }, POLL_INTERVAL_MS);
}

function setUpOrdersList() {
  const ordersMessage = document.getElementById("orders-message");
  const buttons = document.querySelectorAll("button[data-refresh-order]");
  for (const button of buttons) {
    button.addEventListener("click", async () => {
      const orderId = button.dataset.refreshOrder;
      if (ordersMessage) ordersMessage.textContent = "";
      button.disabled = true;
      button.textContent = "Consultando…";
      prepareOrderQueryMonitor(orderId, "Desde mis pedidos");
      try {
        const nextStatus = await refreshOrder(orderId);
        if (monitor.shouldPause()) {
          await monitor.waitForContinue(`Consulta de ${orderId} (${nextStatus}). Recargar lista…`);
        }
        window.location.reload();
      } catch (error) {
        if (ordersMessage) ordersMessage.textContent = `No se pudo consultar ${orderId}: ${error.message}`;
        button.disabled = false;
        button.textContent = "Consultar estado";
      }
    });
  }
}

renderCount(loadCart());

const form = document.getElementById("checkout-form");
if (form) setUpStore(form);

const refresh = document.getElementById("refresh-order");
if (refresh) setUpOrderPage(refresh);

setUpOrdersList();
