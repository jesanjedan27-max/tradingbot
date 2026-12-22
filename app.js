// Deriv EMA 10/20 Step Index scanner
document.addEventListener("DOMContentLoaded", () => {
  const $ = id => document.getElementById(id);

  const startBtn = $("start");
  const pauseBtn = $("pause");
  const stopBtn = $("stop");
  const resetBtn = $("reset");
  const demoBtn = $("demoBtn");
  const liveBtn = $("liveBtn");

  const priceEl = $("price");
  const balanceEl = $("balance");
  const profitEl = $("profit");
  const levelEl = $("level");
  const lastDigitEl = $("lastDigit");
  const logEl = $("log");
  const stakeInput = $("stakeInput");
  const tokenInput = $("tokenInput");

  let stakeIndex = 0;

  const MARKETS = [
    { symbol: "stpRNG", label: "Step Index 100" },
    { symbol: "stpRNG2", label: "Step Index 200" },
    { symbol: "stpRNG3", label: "Step Index 300" },
    { symbol: "stpRNG4", label: "Step Index 400" },
    { symbol: "stpRNG5", label: "Step Index 500" }
  ];

  const AUTO_MARKET = "AUTO";
  let selectedMarket = AUTO_MARKET;
  let recoveryMarketSymbol = null;
  let recoveryDirection = null;
  let consecutiveLosses = 0;
  let recoveryCycleActive = false;
  let recoveryTradePending = false;

  const FALLBACK_DECIMALS = {
    stpRNG: 2,
    stpRNG2: 2,
    stpRNG3: 2,
    stpRNG4: 2,
    stpRNG5: 2
  };

  const EMA_FAST_PERIOD = 10;
  const EMA_SLOW_PERIOD = 20;
  const EMA_SAMPLE_TICK_INTERVAL = 5;
  const SCAN_WINDOW_SECONDS = 30;
  const CONTRACT_DURATION_SECONDS = 15;
  const TARGET_PROFIT = 10;
  const MAX_LOSS = 300;
  const FLIP_AFTER_LOSSES = 3;

  const STAKE_LADDER_TEMPLATE = [
    0.35, 0.50, 0.83, 1.40, 2.36, 4, 6.75,
    11.4, 19.2, 32.5, 55, 93, 156
  ];

  if (stakeInput) {
    stakeInput.value = STAKE_LADDER_TEMPLATE[0].toFixed(2);
    stakeInput.disabled = true;
    stakeInput.title = "Stake ladder is fixed to the Deriv Bot XML strategy.";
  }

  const symbolDecimals = {};
  const strategyStates = new Map(
    MARKETS.map(market => [market.symbol, createStrategyState()])
  );
  let scanStartEpoch = null;
  let activeTradeSymbol = null;
  let buyRequestPending = false;
  let uncertainTrade = false;

  function decimalsForSymbol(sym) {
    return symbolDecimals[sym] ?? FALLBACK_DECIMALS[sym] ?? 2;
  }

  function decimalsFromPipSize(value, isTickPrecision = false) {
    const pipSize = Number(value);
    if (!Number.isFinite(pipSize) || pipSize <= 0) return null;

    if (isTickPrecision && Number.isInteger(pipSize) && pipSize <= 10) {
      return pipSize;
    }

    if (pipSize >= 1) return 0;

    const decimalPlaces = Math.round(-Math.log10(pipSize));
    if (Math.abs(pipSize - Math.pow(10, -decimalPlaces)) < 1e-10) {
      return decimalPlaces;
    }

    const decimalPart = String(pipSize).split(".")[1];
    return decimalPart ? decimalPart.length : null;
  }

  const savedToken = localStorage.getItem("access_token");

  if (tokenInput && savedToken) {
    tokenInput.value = savedToken;
  }

  const ACCOUNTS = {
    demo: "DOT92927394",
    live: "ROT91650098"
  };

  let account = "demo";
  demoBtn.classList.add("active");

  const marketSelect = $("marketSelect");
  marketSelect.innerHTML = "";

  MARKETS.forEach(m => {
    const opt = document.createElement("option");
    opt.value = m.symbol;
    opt.textContent = m.label;
    marketSelect.appendChild(opt);
  });

  const autoOption = document.createElement("option");
  autoOption.value = AUTO_MARKET;
  autoOption.textContent = "Auto-scan all Step Indices";
  marketSelect.insertBefore(autoOption, marketSelect.firstChild);
  marketSelect.value = selectedMarket;

  marketSelect.addEventListener("change", () => {
    switchMarket(marketSelect.value);
  });

  let ws = null;
  let connectRequestPending = false;
  let running = false;
  let manualStop = false;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;

  const HEARTBEAT_MS = 20000;
  const RECONNECT_BASE_MS = 2000;
  const RECONNECT_MAX_MS = 30000;

  let currentStake = 0;
  let lastBalance = null;
  let paused = false;
  let riskLimitReached = false;
  let totalProfit = 0;

  let waitingProposal = false;
  let tradeInFlight = false;
  let activeContractId = null;
  const LOG_MAX_ENTRIES = 1200;
  const TICK_FLUSH_MS = 60;
  const TICK_BATCH_LIMIT = 200;

  let tickBuffer = [];
  let tickFlushTimer = null;

  function appendLogLine(message, color = "#fff") {
    const entry = document.createElement("div");
    entry.style.color = color;
    entry.textContent = message;
    logEl.appendChild(entry);

    while (logEl.children.length > LOG_MAX_ENTRIES) {
      logEl.removeChild(logEl.firstChild);
    }

    logEl.scrollTop = logEl.scrollHeight;
    console.log(message);
  }

  function startTickFlush() {
    if (tickFlushTimer) return;

    tickFlushTimer = setInterval(() => {
      if (!tickBuffer.length) return;

      const fragment = document.createDocumentFragment();

      tickBuffer
        .splice(0, TICK_BATCH_LIMIT)
        .forEach(({ price, digit, direction, tickSymbol }) => {
          const row = document.createElement("div");
          row.style.color = "#7dd3fc";
          const market = MARKETS.find(item => item.symbol === tickSymbol);
          row.textContent =
            `${market ? market.label : tickSymbol}: ${Number(price).toFixed(decimalsForSymbol(tickSymbol))}${direction} → ${digit}`;
          fragment.appendChild(row);
        });

      logEl.appendChild(fragment);

      while (logEl.children.length > LOG_MAX_ENTRIES) {
        logEl.removeChild(logEl.firstChild);
      }

      logEl.scrollTop = logEl.scrollHeight;
    }, TICK_FLUSH_MS);
  }

  function stopTickFlush() {
    if (!tickFlushTimer) return;

    clearInterval(tickFlushTimer);
    tickFlushTimer = null;
  }

  function digitFromPrice(price, sym) {
    const value = Number(price);
    if (Number.isNaN(value)) return null;

    const str = value.toFixed(decimalsForSymbol(sym));
    return Number(str[str.length - 1]);
  }

  function updateBalance(value) {
    if (typeof value !== "number" || Number.isNaN(value)) return;

    lastBalance = value;

    if (balanceEl) {
      balanceEl.textContent = value.toFixed(2);
    }
  }

  function getStakeSequence() {
    return STAKE_LADDER_TEMPLATE.slice();
  }

  function resetStrategyScan() {
    for (const state of strategyStates.values()) {
      state.tickCount = 0;
      state.seedSamples = [];
      state.fastEma = null;
      state.slowEma = null;
      state.previousLogPrice = null;
      state.invalidEpochWarningLogged = false;
    }
  }

  function createStrategyState() {
    return {
      tickCount: 0,
      seedSamples: [],
      fastEma: null,
      slowEma: null,
      previousLogPrice: null,
      invalidEpochWarningLogged: false,
    };
  }

  function average(values) {
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  }

  function processStrategyTick(price, tickEpoch, tickSymbol) {
    const state = strategyStates.get(tickSymbol);
    if (
      !state ||
      recoveryMarketSymbol ||
      tradeInFlight ||
      activeContractId ||
      buyRequestPending ||
      uncertainTrade ||
      paused
    ) return;

    const epoch = Number(tickEpoch);

    if (!Number.isFinite(epoch)) {
      if (!state.invalidEpochWarningLogged) {
        appendLogLine(
          `EMA analysis paused for ${tickSymbol}: tick data has no valid epoch.`,
          "red"
        );
        state.invalidEpochWarningLogged = true;
      }
      return;
    }

    state.invalidEpochWarningLogged = false;
    state.tickCount += 1;
    if (state.tickCount % EMA_SAMPLE_TICK_INTERVAL !== 0) return;

    if (state.fastEma === null || state.slowEma === null) {
      state.seedSamples.push(price);

      if (state.seedSamples.length < EMA_SLOW_PERIOD) return;

      state.fastEma = average(state.seedSamples.slice(0, EMA_FAST_PERIOD));
      const fastMultiplier = 2 / (EMA_FAST_PERIOD + 1);
      for (const sample of state.seedSamples.slice(EMA_FAST_PERIOD)) {
        state.fastEma =
          (sample - state.fastEma) * fastMultiplier + state.fastEma;
      }
      state.slowEma = average(state.seedSamples);
      state.seedSamples = [];

      appendLogLine(
        `${MARKETS.find(item => item.symbol === tickSymbol).label}: EMA 10/20 ready from every 5th tick.`,
        "#a78bfa"
      );
      return;
    }

    const previousFastEma = state.fastEma;
    const previousSlowEma = state.slowEma;
    const fastMultiplier = 2 / (EMA_FAST_PERIOD + 1);
    const slowMultiplier = 2 / (EMA_SLOW_PERIOD + 1);

    state.fastEma =
      (price - state.fastEma) * fastMultiplier + state.fastEma;
    state.slowEma =
      (price - state.slowEma) * slowMultiplier + state.slowEma;

    let contractType = null;
    if (
      previousFastEma <= previousSlowEma &&
      state.fastEma > state.slowEma
    ) {
      contractType = "CALL";
    } else if (
      previousFastEma >= previousSlowEma &&
      state.fastEma < state.slowEma
    ) {
      contractType = "PUT";
    }

    if (
      !contractType ||
      scanStartEpoch === null ||
      epoch < scanStartEpoch ||
      epoch % 60 >= SCAN_WINDOW_SECONDS ||
      (selectedMarket !== AUTO_MARKET &&
        selectedMarket !== tickSymbol)
    ) return;

    recoveryMarketSymbol = tickSymbol;
    recoveryDirection = contractType;
    appendLogLine(
      `${MARKETS.find(item => item.symbol === tickSymbol).label}: EMA 10/20 ${contractType} crossover in the first 30 seconds; entering immediately.`,
      "lime"
    );
    placeTrade(contractType, tickSymbol);
  }

  function stake() {
    return getStakeSequence()[stakeIndex];
  }

  function clearProposalState() {
    waitingProposal = false;
  }

  function resetToScan(showScanningMessage = true) {
    clearProposalState();
    tradeInFlight = Boolean(activeContractId || uncertainTrade);
    activeTradeSymbol = activeContractId ? activeTradeSymbol : null;
    if (showScanningMessage) {
      appendLogLine("Scanning...", "#a78bfa");
    }
  }

  function fullReset() {
    clearProposalState();
    totalProfit = 0;
    riskLimitReached = false;
    paused = false;
    if (!activeContractId && !buyRequestPending && !uncertainTrade) {
      stakeIndex = 0;
      consecutiveLosses = 0;
      recoveryMarketSymbol = null;
      recoveryDirection = null;
      currentStake = 0;
      recoveryCycleActive = false;
      recoveryTradePending = false;
      tradeInFlight = false;
      activeTradeSymbol = null;
    }
    resetStrategyScan();
    tickBuffer.length = 0;
    if (profitEl) profitEl.textContent = "0.00";
    if (levelEl) levelEl.textContent = "0";
  }

  function startHeartbeat() {
    stopHeartbeat();

    heartbeatTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendMessage({ ping: 1 });
      }
    }, HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function cancelReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (manualStop || !running) return;

    cancelReconnect();
    reconnectAttempts += 1;

    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(1.5, reconnectAttempts - 1),
      RECONNECT_MAX_MS
    );

    appendLogLine(
      `Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})...`,
      "orange"
    );

    reconnectTimer = setTimeout(() => {
      if (!manualStop && running) {
        connect();
      }
    }, delay);
  }

  function switchMarket(newSymbol) {
    if (newSymbol === selectedMarket) return;

    selectedMarket = newSymbol;
    const marketMeta = MARKETS.find(market => market.symbol === newSymbol);
    const marketLabel =
      newSymbol === AUTO_MARKET
        ? "Auto-scan all Step Indices"
        : marketMeta ? marketMeta.label : newSymbol;

    appendLogLine(
      `Market filter → ${marketLabel}`,
      "#f59e0b"
    );
  }

  function buildProposal(contractType, tradeSymbol) {
    return {
      proposal: 1,
      contract_type: contractType,
      currency: "USD",
      amount: stake(),
      basis: "stake",
      duration: CONTRACT_DURATION_SECONDS,
      duration_unit: "s",
      underlying_symbol: tradeSymbol
    };
  }

  function sendMessage(data) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      appendLogLine("WS not open; cannot send.", "red");
      return false;
    }

    try {
      ws.send(JSON.stringify(data));
      return true;
    } catch (error) {
      appendLogLine(`WebSocket send failed: ${error.message}`, "red");
      return false;
    }
  }

  function placeTrade(contractType, tradeSymbol) {
    if (
      waitingProposal ||
      tradeInFlight ||
      activeContractId ||
      buyRequestPending ||
      uncertainTrade ||
      paused
    ) {
      appendLogLine("Trade already in progress.", "orange");
      return;
    }

    tradeInFlight = true;
    activeTradeSymbol = tradeSymbol;
    try {
      const proposal = buildProposal(contractType, tradeSymbol);
      waitingProposal = true;
      appendLogLine(
        `TRADE ${contractType} ${tradeSymbol} duration=${proposal.duration}s stake=${proposal.amount}`,
        "lime"
      );
      if (!sendMessage(proposal)) {
        clearProposalState();
        tradeInFlight = false;
        activeTradeSymbol = null;
      }
    } catch (error) {
      tradeInFlight = false;
      activeTradeSymbol = null;
      appendLogLine(`Cannot build Rise/Fall proposal: ${error.message}`, "red");
    }
  }

  function startPendingRecoveryTrade() {
    if (
      !recoveryTradePending ||
      !running ||
      paused ||
      !recoveryMarketSymbol ||
      !recoveryDirection ||
      tradeInFlight ||
      activeContractId ||
      buyRequestPending ||
      uncertainTrade ||
      !ws ||
      ws.readyState !== WebSocket.OPEN
    ) return;

    appendLogLine(
      `Recovery continues immediately on ${recoveryMarketSymbol} with ${recoveryDirection}.`,
      "orange"
    );
    placeTrade(recoveryDirection, recoveryMarketSymbol);
  }

  function onTick(price, tickEpoch, tickSymbol, tickPipSize) {
    if (!running || paused || !strategyStates.has(tickSymbol)) return;

    const tickDecimals = decimalsFromPipSize(tickPipSize, true);
    if (tickDecimals !== null && tickDecimals <= 10) {
      symbolDecimals[tickSymbol] = tickDecimals;
    }

    const d = digitFromPrice(price, tickSymbol);
    if (d === null) return;

    if (
      priceEl &&
      (selectedMarket === AUTO_MARKET || selectedMarket === tickSymbol)
    ) {
      const market = MARKETS.find(item => item.symbol === tickSymbol);
      const formattedPrice =
        Number(price).toFixed(decimalsForSymbol(tickSymbol));
      priceEl.textContent =
        selectedMarket === AUTO_MARKET && market
          ? `${market.label}: ${formattedPrice}`
          : formattedPrice;
    }

    if (
      lastDigitEl &&
      (selectedMarket === AUTO_MARKET || selectedMarket === tickSymbol)
    ) {
      const market = MARKETS.find(item => item.symbol === tickSymbol);
      lastDigitEl.textContent =
        selectedMarket === AUTO_MARKET && market
          ? `${market.label}: ${d}`
          : d;
    }

    const currentPrice = Number(price);
    const state = strategyStates.get(tickSymbol);
    const direction =
      state.previousLogPrice === null
        ? "·"
        : currentPrice > state.previousLogPrice
          ? "↑"
          : currentPrice < state.previousLogPrice
            ? "↓"
            : "→";

    tickBuffer.push({ price, digit: d, direction, tickSymbol });
    if (tickBuffer.length > TICK_BATCH_LIMIT * 4) {
      tickBuffer.splice(0, tickBuffer.length - TICK_BATCH_LIMIT * 4);
    }
    state.previousLogPrice = currentPrice;
    processStrategyTick(currentPrice, tickEpoch, tickSymbol);
  }

  async function connect() {
    if (connectRequestPending || (ws && ws.readyState !== WebSocket.CLOSED)) {
      appendLogLine("Connection is already opening or open.", "orange");
      return;
    }

    if (activeContractId) {
      clearProposalState();
      tradeInFlight = true;
      appendLogLine(
        `Reconnecting to active contract ${activeContractId}; waiting for settlement before scanning again.`,
        "orange"
      );
    } else if (buyRequestPending) {
      uncertainTrade = true;
      tradeInFlight = true;
      appendLogLine(
        "A buy request was sent but its result was not received. Automatic trading is locked to prevent a duplicate order; verify the account's open contracts before restarting.",
        "red"
      );
    } else if (uncertainTrade) {
      tradeInFlight = true;
      appendLogLine(
        "Trading remains locked because a previous buy may have executed. Verify Deriv open contracts before using Reset or continuing.",
        "red"
      );
    } else {
      clearProposalState();
      tradeInFlight = false;
      activeTradeSymbol = null;
    }

    ws = null;
    scanStartEpoch = null;

    const accountId = ACCOUNTS[account];
    const inputToken = tokenInput?.value.trim();
    const storedToken = localStorage.getItem("access_token");
    const accessToken = inputToken || storedToken;

    if (!accessToken) {
      appendLogLine(
        "Missing access_token. Paste it in the Access Token field.",
        "red"
      );
      return;
    }

    if (inputToken) {
      localStorage.setItem("access_token", accessToken);
    }

    connectRequestPending = true;
    try {
      const response = await fetch(
        `https://api.derivws.com/trading/v1/options/accounts/${accountId}/otp`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Deriv-App-ID": "33wZZKTFZrmsZgFaAH53Z"
          }
        }
      );

      const text = await response.text();

      if (!response.ok) {
        appendLogLine(
          `OTP request failed ${response.status}.`,
          "red"
        );

        appendLogLine(text, "red");

        if (!manualStop && running) {
          scheduleReconnect();
        }

        return;
      }

      let data;

      try {
        data = JSON.parse(text);
      } catch {
        appendLogLine("OTP response is not JSON.", "red");
        appendLogLine(text, "red");

        if (!manualStop && running) {
          scheduleReconnect();
        }

        return;
      }

      if (!data?.data?.url) {
        appendLogLine("OTP response missing data.url.", "red");
        appendLogLine(JSON.stringify(data), "red");

        if (!manualStop && running) {
          scheduleReconnect();
        }

        return;
      }

      ws = new WebSocket(data.data.url);

      ws.onopen = () => {
        if (manualStop || !running) {
          ws.close();
          return;
        }

        appendLogLine("WS connected.", "lime");

        reconnectAttempts = 0;
        cancelReconnect();
        startHeartbeat();
        startTickFlush();

        sendMessage({
          active_symbols: "full"
        });

        MARKETS.forEach(market => {
          sendMessage({
            ticks: market.symbol,
            subscribe: 1
          });
        });

        sendMessage({ time: 1 });
        sendMessage({
          balance: 1
        });

        if (activeContractId) {
          sendMessage({
            proposal_open_contract: 1,
            contract_id: activeContractId,
            subscribe: 1
          });
        }

        startPendingRecoveryTrade();
      };

      ws.onmessage = e => {
        let payload;

        try {
          payload = JSON.parse(e.data);
        } catch {
          return;
        }

        if (payload.error) {
          const message =
            payload.error.message ||
            JSON.stringify(payload.error);

          appendLogLine(`Error: ${message}`, "red");

          if (waitingProposal && payload.echo_req) {
            const echoedRequest = {};
            [
              "proposal",
              "contract_type",
              "amount",
              "basis",
              "currency",
              "duration",
              "duration_unit",
              "underlying_symbol"
            ].forEach(key => {
              if (Object.prototype.hasOwnProperty.call(payload.echo_req, key)) {
                echoedRequest[key] = payload.echo_req[key];
              }
            });
            appendLogLine(
              `Deriv echoed proposal request: ${JSON.stringify(echoedRequest)}`,
              "orange"
            );
          }

          if (waitingProposal && payload.error.details) {
            appendLogLine(
              `Proposal validation details: ${JSON.stringify(payload.error.details)}`,
              "orange"
            );
          }

          if (payload.echo_req && payload.echo_req.buy) {
            buyRequestPending = false;
            recoveryTradePending = false;
            tradeInFlight = false;
            activeTradeSymbol = null;
            if (!recoveryCycleActive) {
              recoveryMarketSymbol = null;
              recoveryDirection = null;
            }
          } else if (waitingProposal) {
            clearProposalState();
            if (recoveryCycleActive) {
              recoveryTradePending = false;
            }
            tradeInFlight = false;
            activeTradeSymbol = null;
            if (!recoveryCycleActive) {
              recoveryMarketSymbol = null;
              recoveryDirection = null;
            }
          }

          return;
        }

        switch (payload.msg_type) {
          case "tick":
            onTick(
              payload.tick.quote,
              payload.tick.epoch,
              payload.tick.symbol,
              payload.tick.pip_size
            );
            break;

          case "time": {
            const serverEpoch = Number(payload.time);
            if (Number.isFinite(serverEpoch) && scanStartEpoch === null) {
              scanStartEpoch =
                Math.floor(serverEpoch / 60) * 60 + 60;
              appendLogLine(
                `Deriv time synchronized. Scanning starts at the next minute boundary (${new Date(scanStartEpoch * 1000).toLocaleTimeString()}).`,
                "#38bdf8"
              );
            }
            break;
          }

          case "balance":
            if (payload.balance?.balance !== undefined) {
              updateBalance(Number(payload.balance.balance));
            }
            break;

          case "active_symbols": {
            const list = payload.active_symbols;

            if (Array.isArray(list)) {
              const wanted = new Set(MARKETS.map(market => market.symbol));

              list.forEach(entry => {
                if (!entry) {
                  return;
                }

                const entrySymbol =
                  entry.underlying_symbol || entry.symbol;
                if (!wanted.has(entrySymbol)) return;

                const pipSize = Number(entry.pip_size ?? entry.pip);
                const dec =
                  pipSize > 0 && pipSize < 1
                    ? decimalsFromPipSize(pipSize)
                    : null;
                if (dec !== null && dec <= 10) {
                  symbolDecimals[entrySymbol] = dec;
                }
              });
            }

            break;
          }

          case "proposal":
            if (!waitingProposal) {
              break;
            }

            clearProposalState();

            if (!payload.proposal) {
              appendLogLine(
                "Proposal response missing payload.",
                "red"
              );

              tradeInFlight = false;
              activeTradeSymbol = null;
              if (recoveryCycleActive) {
                recoveryTradePending = false;
              }
              break;
            }

            currentStake = Number(
              payload.proposal.ask_price || 0
            );

            buyRequestPending = true;
            if (!sendMessage({
              buy: payload.proposal.id,
              price: payload.proposal.ask_price
            })) {
              buyRequestPending = false;
              tradeInFlight = false;
              activeTradeSymbol = null;
            }

            break;

          case "buy":
            activeContractId =
              payload.buy?.contract_id || null;

            if (!activeContractId) {
              buyRequestPending = false;
              recoveryTradePending = false;
              tradeInFlight = false;
              activeTradeSymbol = null;
              break;
            }

            buyRequestPending = false;
            recoveryTradePending = false;
            currentStake = Number(payload.buy.buy_price || currentStake);
            recoveryCycleActive = true;

            sendMessage({
              proposal_open_contract: 1,
              contract_id: activeContractId,
              subscribe: 1
            });

            break;

          case "proposal_open_contract": {
            const contract =
              payload.proposal_open_contract;

            if (!contract) {
              return;
            }

            if (
              contract.balance_after !== undefined &&
              !Number.isNaN(Number(contract.balance_after))
            ) {
              updateBalance(Number(contract.balance_after));
            }

            if (
              contract.is_sold &&
              activeContractId &&
              String(contract.contract_id) === String(activeContractId)
            ) {
              activeContractId = null;

              const pnl = Number(contract.profit || 0);
              totalProfit += pnl;

              if (profitEl) {
                profitEl.textContent =
                  totalProfit.toFixed(2);
              }

              if (pnl > 0) {
                currentStake = 0;
                stakeIndex = 0;
                consecutiveLosses = 0;
                recoveryMarketSymbol = null;
                recoveryDirection = null;
                recoveryCycleActive = false;
                recoveryTradePending = false;
                resetStrategyScan();
                appendLogLine(
                  `WIN +${pnl.toFixed(2)} | stake ladder reset to ${getStakeSequence()[0].toFixed(2)}.`,
                  "lime"
                );
              } else if (pnl < 0) {
                consecutiveLosses += 1;
                const stakeSequence = getStakeSequence();
                stakeIndex += 1;
                if (stakeIndex >= stakeSequence.length) {
                  stakeIndex = 0;
                }

                if (consecutiveLosses >= FLIP_AFTER_LOSSES) {
                  recoveryDirection =
                    recoveryDirection === "CALL" ? "PUT" : "CALL";
                  consecutiveLosses = 0;
                  appendLogLine(
                    `Three consecutive losses: recovery direction flipped to ${recoveryDirection}.`,
                    "orange"
                  );
                }

                appendLogLine(
                  `LOSS ${pnl.toFixed(2)} | next ladder stake=${stakeSequence[stakeIndex].toFixed(2)} | recovery ${recoveryDirection || "direction pending"} on ${activeTradeSymbol || recoveryMarketSymbol || "selected market"}.`,
                  "red"
                );
                currentStake = 0;
                recoveryTradePending = true;
              } else {
                appendLogLine(
                  "BREAKEVEN: recovery remains locked to the same market and direction; repeating the current stake.",
                  "orange"
                );
                currentStake = 0;
                recoveryTradePending = true;
              }

              if (levelEl) {
                levelEl.textContent = stakeIndex;
              }

              if (
                totalProfit >= TARGET_PROFIT ||
                totalProfit <= -MAX_LOSS
              ) {
                paused = true;
                riskLimitReached = true;
                recoveryTradePending = false;
                appendLogLine(
                  totalProfit >= TARGET_PROFIT
                    ? `Profit target ${TARGET_PROFIT.toFixed(2)} reached. Trading paused.`
                    : `Maximum loss ${MAX_LOSS.toFixed(2)} reached. Trading paused.`,
                  "yellow"
                );
              }

              resetToScan(!recoveryTradePending && !paused);
              startPendingRecoveryTrade();

              if (
                ws &&
                ws.readyState === WebSocket.OPEN
              ) {
                sendMessage({
                  balance: 1
                });
              }
            }

            break;
          }

          default:
            break;
        }
      };

      ws.onclose = () => {
        stopTickFlush();
        stopHeartbeat();
        ws = null;

        if (buyRequestPending && !activeContractId) {
          uncertainTrade = true;
          tradeInFlight = true;
          appendLogLine(
            "Connection closed before the buy response arrived. Automatic orders are locked to avoid a possible duplicate; check open contracts in Deriv.",
            "red"
          );
        } else if (waitingProposal && !activeContractId) {
          clearProposalState();
          tradeInFlight = false;
          activeTradeSymbol = null;
          if (!recoveryCycleActive) {
            recoveryMarketSymbol = null;
            recoveryDirection = null;
          }
        }

        if (!manualStop && running) {
          scheduleReconnect();
        }
      };

      ws.onerror = ev => {
        console.error("WebSocket error:", ev);
      };

    } catch (err) {
      appendLogLine(
        `OTP fetch failed: ${String(err)}`,
        "red"
      );

      console.error(err);

      if (!manualStop && running) {
        scheduleReconnect();
      }
    } finally {
      connectRequestPending = false;
    }
  }

  startBtn.onclick = () => {
    running = true;
    manualStop = false;
    reconnectAttempts = 0;

    cancelReconnect();
    connect();
    startTickFlush();

    appendLogLine("BOT STARTED", "lime");
  };

  pauseBtn.onclick = () => {
    if (paused && riskLimitReached) {
      appendLogLine(
        "Risk limit reached. Use Reset only after confirming the account position and your intended limits.",
        "red"
      );
      return;
    }

    paused = !paused;
    appendLogLine(
      paused ? "PAUSED" : "RUNNING",
      "yellow"
    );
    if (!paused) {
      startPendingRecoveryTrade();
    }
  };

  stopBtn.onclick = () => {
    running = false;
    manualStop = true;

    cancelReconnect();
    stopHeartbeat();

    if (ws) {
      ws.close();
    }

    stopTickFlush();
    appendLogLine("STOPPED", "red");
  };

  resetBtn.onclick = () => {
    fullReset();

    if (profitEl) {
      profitEl.textContent = "0.00";
    }

    if (levelEl) {
      levelEl.textContent = "0";
    }

    if (balanceEl) {
      balanceEl.textContent = "-";
    }

    appendLogLine("RESET DONE", "orange");
  };

  demoBtn.onclick = () => {
    account = "demo";

    demoBtn.classList.add("active");
    liveBtn.classList.remove("active");

    appendLogLine("DEMO MODE", "blue");

    const mi = $("modeIndicator");

    if (mi) {
      mi.textContent = "JESAN 💲 MODE - DEMO";
      mi.classList.add("demo");
      mi.classList.remove("live");
    }
  };

  liveBtn.onclick = () => {
    account = "live";

    liveBtn.classList.add("active");
    demoBtn.classList.remove("active");

    appendLogLine("LIVE MODE", "red");

    const mi = $("modeIndicator");

    if (mi) {
      mi.textContent = "JESAN 💲 MODE - LIVE";
      mi.classList.add("live");
      mi.classList.remove("demo");
    }
  };

  window.addEventListener("beforeunload", () => {
    manualStop = true;

    cancelReconnect();
    stopHeartbeat();

    if (ws) {
      ws.close();
    }

    stopTickFlush();
  });
});
