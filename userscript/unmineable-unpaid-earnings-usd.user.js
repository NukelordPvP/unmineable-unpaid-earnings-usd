
// ==UserScript==
// @name         unMineable - Unpaid Earnings + Payments USD
// @namespace    https://unmineable.com/
// @version      3.0
// @description  Displays USD values and price provider sources for unpaid balances and completed payments
// @match        https://unmineable.com/account/*
// @grant        GM_xmlhttpRequest
// @connect      pro-api.coinmarketcap.com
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
    const pendingRequests = {};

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
    // COINMARKETCAP LOOKUPS
    // ============================================================

    // Pearl Research has a specific CoinMarketCap slug.
    // Do not use the generic PRL ticker because it can identify
    // an unrelated cryptocurrency.

    const CMC_SLUGS = {
        PRL: 'pearlresearch'
    };

    // ============================================================
    // COIN NORMALIZATION
    // ============================================================

    function normalizeCoin(coin) {
        if (!coin) return null;

        coin = coin.toUpperCase().trim();

        if (coin === 'PEARL') return 'PRL';

        return coin;
    }

    // ============================================================
    // COIN DETECTION: UNPAID BALANCE CARDS
    // ============================================================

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

    // ============================================================
    // COIN DETECTION: PAYMENT HISTORY
    // ============================================================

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
        if (!Number.isFinite(price) || price <= 0) {
            return;
        }

        priceCache[coin] = {
            price: price,
            timestamp: Date.now(),
 source: source
        };

        console.log(
            '[unMineable USD]',
            coin + '/USD:',
            price,
            '[' + source + ']'
        );

        updateAllDisplays();
    }

    // ============================================================
    // REQUEST FAILURE HANDLING
    // ============================================================

    function requestFailed(coin, provider, error) {
        console.warn(
            '[unMineable USD] ' + provider + ' failed for ' + coin,
            error || ''
        );
    }

    // ============================================================
    // COINMARKETCAP PRICE EXTRACTION
    // ============================================================

    function extractCMCPrice(node, coin, slug) {
        if (!node) return null;

        if (Array.isArray(node)) {
            // Prefer the matching symbol or slug.
            for (const item of node) {
                if (!item || typeof item !== 'object') continue;

                const itemSymbol = normalizeCoin(item.symbol);
                const itemSlug = String(item.slug || '').toLowerCase();

                if (
                    (slug && itemSlug === slug) ||
                    (!slug && itemSymbol === coin)
                ) {
                    const price = extractCMCPrice(
                        item,
                        coin,
                        slug
                    );

                    if (price) return price;
                }
            }

            // A slug-specific request should only return the
            // requested asset. Accept a single returned result.
            if (slug && node.length === 1) {
                return extractCMCPrice(node[0], coin, slug);
            }

            return null;
        }

        if (typeof node !== 'object') return null;

        // Simple Price endpoint response.
        if (node.price !== undefined) {
            const price = Number(node.price);

            if (Number.isFinite(price) && price > 0) {
                return price;
            }
        }

        // Quotes Latest endpoint response format.
        if (node.quote?.USD?.price !== undefined) {
            const price = Number(node.quote.USD.price);

            if (Number.isFinite(price) && price > 0) {
                return price;
            }
        }

        // Some responses use an array of quotes.
        if (Array.isArray(node.quote)) {
            const usdQuote = node.quote.find(function (quote) {
                return quote.symbol === 'USD';
            });

            const price = Number(usdQuote?.price);

            if (Number.isFinite(price) && price > 0) {
                return price;
            }
        }

        // Search nested response objects.
        for (const key of Object.keys(node)) {
            const value = node[key];

            if (value && typeof value === 'object') {
                const price = extractCMCPrice(
                    value,
                    coin,
                    slug
                );

                if (price) return price;
            }
        }

        return null;
    }

    // ============================================================
    // COINGECKO FALLBACK
    // ============================================================

    function fetchCoinGecko(coin) {
        const id = COIN_IDS[coin];

        if (!id) {
            fetchBinance(coin);
            return;
        }

        if (Date.now() < coinGeckoRetryAfter) {
            console.warn(
                '[unMineable USD] CoinGecko cooldown active:',
                coin
            );

            fetchBinance(coin);
            return;
        }

        console.log(
            '[unMineable USD] Trying CoinGecko fallback:',
            coin
        );

        const url =
        'https://api.coingecko.com/api/v3/simple/price' +
        '?ids=' + encodeURIComponent(id) +
        '&vs_currencies=usd';

        GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            timeout: 15000,

            onload: function (response) {
                try {
                    if (response.status === 429) {
                        coinGeckoRetryAfter =
                        Date.now() + COINGECKO_RATE_LIMIT_COOLDOWN;

                        requestFailed(
                            coin,
                            'CoinGecko',
                            'HTTP 429 rate limit'
                        );

                        fetchBinance(coin);
                        return;
                    }

                    if (response.status < 200 || response.status >= 300) {
                        requestFailed(
                            coin,
                            'CoinGecko',
                            'HTTP ' + response.status
                        );

                        fetchBinance(coin);
                        return;
                    }

                    const data = JSON.parse(response.responseText);
                    const price = Number(data?.[id]?.usd);

                    if (Number.isFinite(price) && price > 0) {
                        setPrice(coin, price, 'CG');
                    } else {
                        requestFailed(
                            coin,
                            'CoinGecko',
                            'No USD price returned'
                        );

                        fetchBinance(coin);
                    }

                } catch (error) {
                    requestFailed(coin, 'CoinGecko', error);
                    fetchBinance(coin);
                }
            },

            onerror: function () {
                requestFailed(coin, 'CoinGecko', 'Network error');
                fetchBinance(coin);
            },

            ontimeout: function () {
                requestFailed(coin, 'CoinGecko', 'Request timed out');
                fetchBinance(coin);
            }
        });
    }

    // ============================================================
    // BINANCE FINAL FALLBACK
    // ============================================================

    function fetchBinance(coin) {
        // Pearl Research is not listed on Binance.
        if (coin === 'PRL') {
            console.warn(
                '[unMineable USD] Skipping Binance for PRL.'
            );
            return;
        }

        console.log(
            '[unMineable USD] Trying Binance final fallback:',
            coin
        );

        const url =
        'https://api.binance.com/api/v3/ticker/price?symbol=' +
        encodeURIComponent(coin + 'USDT');

        GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            timeout: 10000,

            onload: function (response) {
                try {
                    if (response.status < 200 || response.status >= 300) {
                        requestFailed(
                            coin,
                            'Binance',
                            'HTTP ' + response.status
                        );
                        return;
                    }

                    const data = JSON.parse(response.responseText);
                    const price = Number(data?.price);

                    if (Number.isFinite(price) && price > 0) {
                        // Binance returns a USDT quote. This is treated
                        // as approximate USD because USDT is near $1.
                        setPrice(coin, price, 'BN');
                    } else {
                        requestFailed(
                            coin,
                            'Binance',
                            'No usable price returned'
                        );
                    }

                } catch (error) {
                    requestFailed(coin, 'Binance', error);
                }
            },

            onerror: function () {
                requestFailed(coin, 'Binance', 'Network error');
            },

            ontimeout: function () {
                requestFailed(coin, 'Binance', 'Request timed out');
            }
        });
    }

    // ============================================================
    // COINMARKETCAP PRIMARY PRICE PROVIDER
    // ============================================================

    function fetchCoinMarketCap(coin) {
        if (!coin || pendingRequests[coin]) return;

        pendingRequests[coin] = true;

        const slug = CMC_SLUGS[coin];

        let lookup;

        if (slug) {
            lookup = 'slug=' + encodeURIComponent(slug);
        } else {
            lookup = 'symbol=' + encodeURIComponent(coin);
        }

        const url =
        'https://pro-api.coinmarketcap.com/public-api/v2/simple/price' +
        '?' + lookup +
        '&convert=USD';

        console.log(
            '[unMineable USD] Trying CoinMarketCap:',
            coin
        );

        GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            timeout: 15000,

            onload: function (response) {
                try {
                    if (response.status < 200 || response.status >= 300) {
                        requestFailed(
                            coin,
                            'CoinMarketCap',
                            'HTTP ' + response.status
                        );

                        fetchCoinGecko(coin);
                        return;
                    }

                    const result = JSON.parse(response.responseText);

                    const errorCode = Number(
                        result?.status?.error_code ?? 0
                    );

                    if (errorCode !== 0) {
                        requestFailed(
                            coin,
                            'CoinMarketCap',
                            result?.status?.error_message ||
                            'API error ' + errorCode
                        );

                        fetchCoinGecko(coin);
                        return;
                    }

                    const price = extractCMCPrice(
                        result?.data,
                        coin,
                        slug
                    );

                    if (Number.isFinite(price) && price > 0) {
                        setPrice(coin, price, 'CMC');
                    } else {
                        requestFailed(
                            coin,
                            'CoinMarketCap',
                            'No matching USD price returned'
                        );

                        fetchCoinGecko(coin);
                    }

                } catch (error) {
                    requestFailed(
                        coin,
                        'CoinMarketCap',
                        error
                    );

                    fetchCoinGecko(coin);

                } finally {
                    delete pendingRequests[coin];
                }
            },

            onerror: function () {
                delete pendingRequests[coin];

                requestFailed(
                    coin,
                    'CoinMarketCap',
                    'Network error'
                );

                fetchCoinGecko(coin);
            },

            ontimeout: function () {
                delete pendingRequests[coin];

                requestFailed(
                    coin,
                    'CoinMarketCap',
                    'Request timed out'
                );

                fetchCoinGecko(coin);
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
    // CREATE SOURCE LABEL
    // ============================================================

    function getSourceLabel(source) {
        const label = document.createElement('span');

        label.className = 'unmineable-price-source';
        label.textContent = source || '';

        label.style.cssText = `
        display: inline-block;
        margin-left: 5px;
        padding: 2px 5px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 700;
        line-height: 1.4;
        color: #ffffff;
        background: ${
            source === 'CMC' ? '#3861fb' :
            source === 'CG' ? '#8dc63f' :
            source === 'BN' ? '#f0b90b' :
            '#777777'
        };
        white-space: nowrap;
        vertical-align: middle;
        pointer-events: none;
        `;

        return label;
    }

    // ============================================================
    // CREATE / UPDATE USD DISPLAY ELEMENT
    // ============================================================

    function updatePriceDisplay(element, value, source, tooltip) {
        if (!element) return;

        // Rebuild the display so the source label always matches
        // the provider that supplied the current cached price.
        element.textContent = formatUSD(value);

        const oldSource = element.querySelector(
            '.unmineable-price-source'
        );

        if (oldSource) {
            oldSource.remove();
        }

        element.appendChild(getSourceLabel(source));

        element.title = tooltip || '';
    }

    // ============================================================
    // CREATE USD DISPLAY FOR UNPAID BALANCE
    // ============================================================

    function getOrCreateUSDElement(balanceElement) {
        const container = balanceElement.parentElement;

        if (!container) return null;

        let element = container.querySelector(
            '.' + USD_ELEMENT_CLASS
        );

        if (!element) {
            element = document.createElement('span');

            element.className = USD_ELEMENT_CLASS;

            element.style.cssText = `
            display: inline-block;
            font-size: 18px;
            font-weight: 500;
            margin-left: 12px;
            color: #4ade80;
            white-space: nowrap;
            vertical-align: middle;
            pointer-events: none;
            `;

            container.appendChild(element);
        }

        return element;
    }

    // ============================================================
    // CREATE USD DISPLAY FOR PAYMENT HISTORY
    // ============================================================

    function getOrCreatePaymentUSDElement(amountElement) {
        const container = amountElement.parentElement;

        if (!container) return null;

        let element = container.querySelector(
            '.' + PAYMENT_USD_ELEMENT_CLASS
        );

        if (!element) {
            element = document.createElement('span');

            element.className = PAYMENT_USD_ELEMENT_CLASS;

            element.style.cssText = `
            display: inline-block;
            margin-left: 10px;
            font-size: 13px;
            font-weight: 600;
            color: #4ade80;
            white-space: nowrap;
            vertical-align: middle;
            pointer-events: none;
            `;

            container.appendChild(element);
        }

        return element;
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

        updatePriceDisplay(
            usdElement,
            usdValue,
            cached.source,
            balance + ' ' + coin +
            ' × $' + cached.price.toLocaleString('en-US') +
            ' ' + coin + '/USD' +
            '\nPrice source: ' + cached.source
        );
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

        const usdValue = amount * cached.price;

        updatePriceDisplay(
            usdElement,
            usdValue,
            cached.source,
            amount + ' ' + coin +
            ' × $' + cached.price.toLocaleString('en-US') +
            ' ' + coin + '/USD' +
            '\nEstimated using the current market price.' +
            '\nPrice source: ' + cached.source
        );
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

        const now = Date.now();

        coins.forEach(function (coin) {
            const cached = priceCache[coin];

            const isStale =
            !cached ||
            now - cached.timestamp >= PRICE_REFRESH_INTERVAL;

            if (!isStale) return;
            if (pendingRequests[coin]) return;

            // CMC is always the first provider attempted.
            fetchCoinMarketCap(coin);
        });
    }

    // ============================================================
    // START
    // ============================================================

    function start() {
        console.log(
            '[unMineable USD] Script v3.0 started.'
        );

        console.log(
            '[unMineable USD] Provider priority: CMC > CG > BN.'
        );

        console.log(
            '[unMineable USD] Source labels: CMC = CoinMarketCap, CG = CoinGecko, BN = Binance.'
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
