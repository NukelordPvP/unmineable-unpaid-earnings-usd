
// ==UserScript==
// @name         unMineable - Unpaid Earnings + Payments USD
// @namespace    https://unmineable.com/
// @version      2.8
// @description  Shows USD equivalents for unpaid balances and completed payments
// @match        https://unmineable.com/account/*
// @grant        GM_xmlhttpRequest
// @connect      api.coingecko.com
// @connect      api.binance.com
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ============================================================
    // CONFIGURATION
    // ============================================================

    const USD_ELEMENT_CLASS = 'unmineable-usd-value';
    const PAYMENT_USD_ELEMENT_CLASS = 'unmineable-payment-usd-value';

    const BALANCE_UPDATE_INTERVAL = 2000;
    const PRICE_REFRESH_INTERVAL = 5 * 60 * 1000;
    const COINGECKO_RATE_LIMIT_COOLDOWN = 5 * 60 * 1000;

    const priceCache = {};
    const pendingBinanceRequests = {};

    let coinGeckoRequestPending = false;
    let coinGeckoRetryAfter = 0;

    // ============================================================
    // COINGECKO COIN IDS
    // ============================================================

    const COIN_IDS = {
        BTC: 'bitcoin',
        ETH: 'ethereum',
        USDT: 'tether',
        USDC: 'usd-coin',
        BNB: 'binancecoin',
        XRP: 'ripple',
        DOGE: 'dogecoin',
        LTC: 'litecoin',
        BCH: 'bitcoin-cash',
        XMR: 'monero',
        RVN: 'ravencoin',
        KAS: 'kaspa',
        CLORE: 'clore-ai',
        ETC: 'ethereum-classic',
        ADA: 'cardano',
        SOL: 'solana',
        TON: 'the-open-network',
        ALPH: 'alephium',
        ERG: 'ergo',
        NEXA: 'nexa',
        DNX: 'dynex',
        CFX: 'conflux-token',
        KLS: 'klever',
        PYI: 'pay-it-now',
        MEWC: 'meowcoin',
        RXD: 'radiant',
        XLM: 'stellar',
        LINK: 'chainlink',
        CRV: 'curve-dao-token',
        FTM: 'fantom',
        MATIC: 'matic-network',
        POL: 'polygon-ecosystem-token',
        PRL: 'pearl-2'
    };

    // ============================================================
    // COIN DETECTION
    // ============================================================

    function normalizeCoin(coin) {
        if (!coin) return null;

        coin = coin.toUpperCase().trim();

        // Normalize Pearl display ticker variants.
        if (coin === 'PEARL') return 'PRL';

        return coin;
    }

    // Detect coin from an unpaid asset card.
    function detectCoin(card) {
        const logo = card.querySelector('.coin-logo');
        if (!logo) return null;

        const alt = logo.getAttribute('alt') || '';
        const src = logo.getAttribute('src') || '';

        let match = alt.match(/^([A-Z0-9]+)\s+logo$/i);

        if (match) {
            return normalizeCoin(match[1]);
        }

        match = src.match(/\/([A-Z0-9]+)\.png/i);

        if (match) {
            return normalizeCoin(match[1]);
        }

        return null;
    }

    // Detect coin from an individual payment row.
    function detectPaymentCoin(payment) {
        const logo = payment.querySelector('.col.coin img.logo');

        if (logo) {
            const alt = logo.getAttribute('alt') || '';
            const src = logo.getAttribute('src') || '';

            let match = alt.match(/^([A-Z0-9]+)\s+(?:logo|icon)$/i);

            if (match) {
                return normalizeCoin(match[1]);
            }

            match = src.match(/\/([A-Z0-9]+)\.(?:png|gif|svg)/i);

            if (match) {
                return normalizeCoin(match[1]);
            }
        }

        // Fallback: use the visible ticker.
        const ticker = payment.querySelector('.col.coin strong');

        if (ticker) {
            return normalizeCoin(ticker.textContent);
        }

        return null;
    }

    // ============================================================
    // SAVE PRICE
    // ============================================================

    function setPrice(coin, price, source) {
        if (!Number.isFinite(price) || price <= 0) return;

        priceCache[coin] = {
            price: price,
            timestamp: Date.now(),
 source: source
        };

        console.log(
            '[unMineable USD]',
            coin + '/USD:',
            price,
            '(' + source + ')'
        );

        updateAllDisplays();
    }

    // ============================================================
    // BINANCE BACKUP
    // ============================================================

    function fetchBinance(coin) {
        // Avoid potentially unrelated PRL ticker on Binance.
        if (coin === 'PRL' || !coin || pendingBinanceRequests[coin]) {
            return;
        }

        pendingBinanceRequests[coin] = true;

        GM_xmlhttpRequest({
            method: 'GET',

            url:
            'https://api.binance.com/api/v3/ticker/price?symbol=' +
            encodeURIComponent(coin + 'USDT'),

                          timeout: 10000,

                          onload: function (response) {
                              try {
                                  if (response.status < 200 || response.status >= 300) {
                                      console.warn(
                                          '[unMineable USD] Binance HTTP error:',
                                          coin,
                                          response.status
                                      );
                                      return;
                                  }

                                  const data = JSON.parse(response.responseText);
                                  const price = Number(data?.price);

                                  if (Number.isFinite(price) && price > 0) {
                                      // Binance provides a USDT quote. Treat it as an
                                      // approximate USD price for display purposes.
                                      setPrice(coin, price, 'Binance (USDT quote, approx. USD)');
                                  } else {
                                      console.warn(
                                          '[unMineable USD] Binance price unavailable:',
                                          coin
                                      );
                                  }

                              } catch (error) {
                                  console.error(
                                      '[unMineable USD] Binance response error:',
                                      coin,
                                      error
                                  );

                              } finally {
                                  delete pendingBinanceRequests[coin];
                              }
                          },

                          onerror: function () {
                              delete pendingBinanceRequests[coin];

                              console.warn(
                                  '[unMineable USD] Binance unavailable:',
                                  coin
                              );
                          },

                          ontimeout: function () {
                              delete pendingBinanceRequests[coin];

                              console.warn(
                                  '[unMineable USD] Binance request timed out:',
                                  coin
                              );
                          }
        });
    }

    // ============================================================
    // BATCH COINGECKO REQUEST
    // ============================================================

    function fetchCoinGeckoBatch(coins) {
        if (!coins.length || coinGeckoRequestPending) return;
        if (Date.now() < coinGeckoRetryAfter) return;

        const coinToId = {};
        const ids = [];

        coins.forEach(function (coin) {
            const id = COIN_IDS[coin];

            if (id && !ids.includes(id)) {
                ids.push(id);
                coinToId[coin] = id;
            }
        });

        if (!ids.length) return;

        coinGeckoRequestPending = true;

        const url =
        'https://api.coingecko.com/api/v3/simple/price' +
        '?ids=' + encodeURIComponent(ids.join(',')) +
        '&vs_currencies=usd';

        console.log(
            '[unMineable USD] CoinGecko batch request:',
            coins.join(', ')
        );

        GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            timeout: 15000,

            onload: function (response) {
                try {
                    if (response.status === 429) {
                        coinGeckoRetryAfter =
                        Date.now() + COINGECKO_RATE_LIMIT_COOLDOWN;

                        console.warn(
                            '[unMineable USD] CoinGecko rate limited (429). ' +
                            'Pausing for 5 minutes.'
                        );

                        return;
                    }

                    if (response.status < 200 || response.status >= 300) {
                        console.warn(
                            '[unMineable USD] CoinGecko HTTP error:',
                            response.status
                        );

                        return;
                    }

                    const data = JSON.parse(response.responseText);

                    coins.forEach(function (coin) {
                        const id = coinToId[coin];
                        const price = Number(data?.[id]?.usd);

                        if (Number.isFinite(price) && price > 0) {
                            setPrice(coin, price, 'CoinGecko');

                        } else {
                            console.warn(
                                '[unMineable USD] CoinGecko returned no price:',
                                coin,
                                'ID:',
                                id
                            );

                            // Never use Binance fallback for Pearl.
                            if (coin !== 'PRL') {
                                fetchBinance(coin);
                            }
                        }
                    });

                } catch (error) {
                    console.error(
                        '[unMineable USD] CoinGecko batch response error:',
                        error
                    );

                } finally {
                    coinGeckoRequestPending = false;
                }
            },

            onerror: function () {
                coinGeckoRequestPending = false;

                console.warn(
                    '[unMineable USD] CoinGecko network error; ' +
                    'retaining cached prices.'
                );
            },

            ontimeout: function () {
                coinGeckoRequestPending = false;

                console.warn(
                    '[unMineable USD] CoinGecko request timed out; ' +
                    'retaining cached prices.'
                );
            }
        });
    }

    // ============================================================
    // USD FORMATTING
    // ============================================================

    function formatUSD(value) {
        return '≈ $' + value.toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        }) + ' USD';
    }

    // ============================================================
    // CREATE USD DISPLAY FOR UNPAID BALANCE
    // ============================================================

    function getOrCreateUSDElement(balanceElement) {
        const container = balanceElement.parentElement;

        if (!container) return null;

        let usdElement = container.querySelector(
            '.' + USD_ELEMENT_CLASS
        );

        if (!usdElement) {
            usdElement = document.createElement('span');

            usdElement.className = USD_ELEMENT_CLASS;

            usdElement.style.cssText = `
            display: inline-block;
            font-size: 18px;
            font-weight: 500;
            margin-left: 12px;
            color: #4ade80;
            white-space: nowrap;
            vertical-align: middle;
            pointer-events: none;
            `;

            container.appendChild(usdElement);
        }

        return usdElement;
    }

    // ============================================================
    // CREATE USD DISPLAY FOR COMPLETED PAYMENT
    // ============================================================

    function getOrCreatePaymentUSDElement(amountElement) {
        const container = amountElement.parentElement;

        if (!container) return null;

        let usdElement = container.querySelector(
            '.' + PAYMENT_USD_ELEMENT_CLASS
        );

        if (!usdElement) {
            usdElement = document.createElement('span');

            usdElement.className = PAYMENT_USD_ELEMENT_CLASS;

            usdElement.style.cssText = `
            display: inline-block;
            margin-left: 10px;
            font-size: 13px;
            font-weight: 600;
            color: #4ade80;
            white-space: nowrap;
            vertical-align: middle;
            pointer-events: none;
            `;

            container.appendChild(usdElement);
        }

        return usdElement;
    }

    // ============================================================
    // UPDATE INDIVIDUAL UNPAID ASSET CARD
    // ============================================================

    function updateCard(card) {
        const balanceElement = card.querySelector('.count-up-balance');

        if (!balanceElement) return;

        const detectedCoin = detectCoin(card);

        if (!detectedCoin) return;

        const coin = normalizeCoin(detectedCoin);

        const balanceText = balanceElement.textContent.trim();

        const balance = parseFloat(
            balanceText.replace(/,/g, '')
        );

        if (!Number.isFinite(balance)) return;

        const usdElement = getOrCreateUSDElement(balanceElement);

        if (!usdElement) return;

        const cached = priceCache[coin];

        if (!cached) {
            usdElement.textContent = '≈ $... USD';

            usdElement.title =
            'Waiting for ' + coin + '/USD price';

            return;
        }

        const usdValue = balance * cached.price;

        usdElement.textContent = formatUSD(usdValue);

        usdElement.title =
        balance + ' ' + coin +
        ' × $' + cached.price.toLocaleString('en-US') +
        ' ' + coin + '/USD' +
        '\nPrice source: ' + cached.source;
    }

    // ============================================================
    // UPDATE INDIVIDUAL PAYMENT ROW
    // ============================================================

    function updatePayment(payment) {
        const amountElement = payment.querySelector(
            '.col.amount .amount-text'
        );

        if (!amountElement) return;

        const detectedCoin = detectPaymentCoin(payment);

        if (!detectedCoin) return;

        const coin = normalizeCoin(detectedCoin);

        const amountText = amountElement.textContent.trim();

        const amount = parseFloat(
            amountText.replace(/,/g, '')
        );

        if (!Number.isFinite(amount)) return;

        const usdElement = getOrCreatePaymentUSDElement(amountElement);

        if (!usdElement) return;

        const cached = priceCache[coin];

        if (!cached) {
            usdElement.textContent = '≈ $... USD';

            usdElement.title =
            'Waiting for ' + coin + '/USD price';

            return;
        }

        // Calculate the approximate USD value using the current market price.
        const usdValue = amount * cached.price;

        usdElement.textContent = formatUSD(usdValue);

        usdElement.title =
        amount + ' ' + coin +
        ' × $' + cached.price.toLocaleString('en-US') +
        ' ' + coin + '/USD' +
        '\nThis is an estimate using the current market price, not the historical payment-time price.' +
        '\nPrice source: ' + cached.source;
    }

    // ============================================================
    // UPDATE ALL ASSET CARDS
    // ============================================================

    function updateAllCards() {
        document.querySelectorAll('.asset-card').forEach(updateCard);
    }

    // ============================================================
    // UPDATE ALL PAYMENT ROWS
    // ============================================================

    function updateAllPayments() {
        document.querySelectorAll(
            '.payments-gallery .wg-item'
        ).forEach(updatePayment);
    }

    // ============================================================
    // UPDATE ALL DISPLAYS
    // ============================================================

    function updateAllDisplays() {
        updateAllCards();
        updateAllPayments();
    }

    // ============================================================
    // REFRESH ALL PRICES
    // ============================================================

    function refreshPrices() {
        const coins = new Set();

        // Unpaid balances.
        document.querySelectorAll('.asset-card').forEach(function (card) {
            const coin = detectCoin(card);

            if (coin) {
                coins.add(normalizeCoin(coin));
            }
        });

        // Payment history.
        document.querySelectorAll(
            '.payments-gallery .wg-item'
        ).forEach(function (payment) {
            const coin = detectPaymentCoin(payment);

            if (coin) {
                coins.add(normalizeCoin(coin));
            }
        });

        const staleCoinGeckoCoins = [];

        const now = Date.now();

        coins.forEach(function (coin) {
            const cached = priceCache[coin];

            const isStale =
            !cached ||
            now - cached.timestamp >= PRICE_REFRESH_INTERVAL;

            if (!isStale) return;

            if (COIN_IDS[coin]) {
                staleCoinGeckoCoins.push(coin);

            } else {
                // Includes unsupported CoinGecko tickers such as QTC.
                fetchBinance(coin);
            }
        });

        fetchCoinGeckoBatch(staleCoinGeckoCoins);
    }

    // ============================================================
    // START
    // ============================================================

    function start() {
        console.log(
            '[unMineable USD] Script v2.8 started.'
        );

        console.log(
            '[unMineable USD] Unpaid balances + Payments USD enabled.'
        );

        updateAllDisplays();
        refreshPrices();

        // Keep displays synchronized with dynamic page changes.
        setInterval(updateAllDisplays, BALANCE_UPDATE_INTERVAL);

        // Refresh market prices every 5 minutes.
        setInterval(refreshPrices, PRICE_REFRESH_INTERVAL);
    }

    setTimeout(start, 2000);

})();
