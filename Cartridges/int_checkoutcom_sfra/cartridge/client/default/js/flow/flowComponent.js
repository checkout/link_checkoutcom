'use strict';

/**
 * Checkout.com Flow component.
 *
 * Shared by the two places Flow is rendered: the standalone CKOFlow-Show page
 * (js/flow.js) and the inline mount in the checkout place order step
 * (js/flow/flowInline.js). It owns loading the Checkout Web Components bundle,
 * mounting the component, and settling the order through CKOFlow-Complete once
 * the gateway confirms the payment.
 *
 * The bundle is injected as a CLASSIC script rather than imported as an ES
 * module. The documented `import { loadCheckoutWebComponents } from ...` form
 * cannot be used here: module scripts are always fetched in CORS mode, and the
 * CDN serves index.js without an Access-Control-Allow-Origin header (an OPTIONS
 * preflight returns 403), so the import is blocked for every storefront origin.
 * A classic script tag is a no-CORS request, and the file is a UMD bundle, so it
 * assigns the loader to window.CheckoutWebComponents instead.
 *
 * Payment methods that take the shopper offsite (iDEAL, Klarna, Multibanco, ...)
 * never reach onPaymentCompleted. Flow redirects them to the success_url or
 * failure_url put on the payment session instead, which is handled server side
 * by CKOFlow-HandleReturn and CKOFlow-HandleFail.
 */

var flowTheme = require('./flowTheme');

var SCRIPT_ID = 'cko-flow-components';

// The UMD global the bundle registers when loaded as a classic script. It is
// the loader function itself, equivalent to the loadCheckoutWebComponents
// named export of the module build.
var LOADER_GLOBAL = 'CheckoutWebComponents';

// The methods that pay with a card whose category Flow reports
var CARD_TYPES = ['card', 'stored_card', 'remember_me'];

/**
 * Parse a JSON configuration value, tolerating an empty or malformed value.
 * @param {string} value The raw JSON string
 * @returns {Object|null} The parsed value, or null
 */
function parseJson(value) {
    if (!value) {
        return null;
    }

    try {
        return JSON.parse(value);
    } catch (e) {
        return null;
    }
}

/**
 * Show an error above the payment form.
 * @param {Object} selectors The container and error element selectors
 * @param {string} message The message to show
 */
function showError(selectors, message) {
    var element = document.querySelector(selectors.error);

    if (!element) {
        return;
    }

    element.textContent = message;
    element.classList.remove('d-none');
}

/**
 * Hide any error currently shown above the payment form.
 * @param {Object} selectors The container and error element selectors
 */
function clearError(selectors) {
    var element = document.querySelector(selectors.error);

    if (element) {
        element.classList.add('d-none');
    }
}

/**
 * Mark the payment form as busy while the order is being settled.
 * @param {Object} selectors The container and error element selectors
 * @param {boolean} busy Whether the form is busy
 */
function setBusy(selectors, busy) {
    var container = document.querySelector(selectors.container);

    if (container) {
        container.classList.toggle('cko-flow-busy', busy);
    }
}

/**
 * Tell the shopper about the commercial card surcharge, above the payment form,
 * before they pay.
 * @param {Object} config The Flow configuration
 * @param {Object} selectors The container and error element selectors
 * @param {boolean} visible Whether the card entered carries the surcharge
 */
function showSurcharge(config, selectors, visible) {
    var container = document.querySelector(selectors.container);
    var notice = document.querySelector('.cko-flow-surcharge');

    if (!notice && container) {
        notice = document.createElement('div');
        notice.className = 'alert alert-info cko-flow-surcharge';
        notice.setAttribute('role', 'status');
        container.parentNode.insertBefore(notice, container);
    }

    if (notice) {
        notice.textContent = visible ? config.surchargeNotice : '';
        notice.classList.toggle('d-none', !visible);
    }
}

/**
 * POST a form to a storefront route, with the CSRF token.
 * @param {Object} config The Flow configuration
 * @param {string} url The route URL
 * @param {Object} fields The form fields
 * @returns {Promise} The parsed JSON response
 */
function postForm(config, url, fields) {
    var body = new window.URLSearchParams();

    Object.keys(fields).forEach(function(name) {
        body.append(name, fields[name]);
    });

    if (config.csrfName && config.csrfToken) {
        body.append(config.csrfName, config.csrfToken);
    }

    return window.fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
        },
        body: body.toString(),
    }).then(function(response) {
        return response.json();
    });
}

/**
 * Ask the storefront to settle the order for a completed Flow payment.
 * @param {Object} config The Flow configuration
 * @param {Object} selectors The container and error element selectors
 * @param {string} paymentId The payment id reported by the Flow component
 */
function completeOrder(config, selectors, paymentId) {
    setBusy(selectors, true);

    postForm(config, config.completeUrl, {
        paymentId: paymentId,
        orderNo: config.orderNo,
    }).then(function(data) {
        if (data && data.redirectUrl) {
            window.location.href = data.redirectUrl;

            return;
        }

        setBusy(selectors, false);
        showError(selectors, (data && data.errorMessage) || config.genericError);
    }).catch(function() {
        // The payment went through, so the shopper is sent to the failure
        // route rather than being left on a dead page; the order is failed
        // and their basket restored there.
        window.location.href = config.failureUrl;
    });
}

/**
 * Read the payment type and card BIN out of the session_data Flow submits
 * (base64 encoded JSON). Only used to tell which card is being paid with.
 * @param {string} sessionData The session_data value
 * @returns {Object} The type and bin, empty when they cannot be read
 */
function readSessionData(sessionData) {
    try {
        var payload = JSON.parse(window.atob(sessionData));

        return {
            type: payload.type,
            bin: String((payload.card_metadata && payload.card_metadata.bin) || ''),
        };
    } catch (e) {
        return {};
    }
}

/**
 * Submit the payment through CKOFlow-Submit, which sets the amount and the
 * order. With the commercial card surcharge on, the category of each card is
 * kept from onCardBinChanged and sent with it.
 * @param {Object} options The loadCheckoutWebComponents options, extended in place
 * @param {Object} config The Flow configuration
 * @param {Object} selectors The container and error element selectors
 * @param {Object} hooks The start() hooks
 */
function addServerSubmit(options, config, selectors, hooks) {
    var categories = {};
    var lastCategory = '';
    var isCardSelected = true;

    /* eslint-disable no-param-reassign */
    if (config.surchargeNotice || config.surchargeUrl) {
        var updateSurcharge = function() {
            var isCommercial = isCardSelected && lastCategory === config.surchargeCategory;

            if (hooks.onCommercialCard) {
                hooks.onCommercialCard(isCommercial);
            } else {
                showSurcharge(config, selectors, isCommercial);
            }
        };

        // Another method is not surcharged, whatever card was typed before
        // choosing it. The card stays in the form, and counts again when the
        // shopper goes back to it
        options.onChange = function(component) {
            var type = component && component.selectedType;
            var isCard = !type || type === 'flow' || CARD_TYPES.indexOf(type) !== -1;

            if (isCard !== isCardSelected) {
                isCardSelected = isCard;
                updateSurcharge();
            }
        };

        options.onCardBinChanged = function(component, cardMetadata) {
            lastCategory = String((cardMetadata && cardMetadata.card_category) || '').toUpperCase();

            if (cardMetadata && cardMetadata.bin) {
                categories[cardMetadata.bin] = lastCategory;
            }

            updateSurcharge();
        };
    }

    options.handleSubmit = function(component, submitData) {
        // The card form of the payment step pays only once its order exists
        if (!config.orderNo) {
            return null;
        }

        config.submitted = true;

        var onFailure = function(message) {
            if (config.cardForm) {
                window.location.href = config.failureUrl;
            } else {
                showError(selectors, message || config.genericError);
            }
        };
        var submitted = readSessionData(submitData.session_data);
        // The metadata BIN has 6 to 8 digits. Wallets and other methods have no
        // category, whatever card was typed before choosing them.
        var category = CARD_TYPES.indexOf(submitted.type) === -1
            ? ''
            : categories[submitted.bin.substring(0, 8)]
                || categories[submitted.bin.substring(0, 7)]
                || categories[submitted.bin.substring(0, 6)]
                || (submitted.type === 'card' ? lastCategory : '');

        clearError(selectors);

        return postForm(config, config.submitUrl, {
            orderNo: config.orderNo,
            sessionData: submitData.session_data,
            cardCategory: category,
            cardForm: config.cardForm ? 'true' : '',
        }).then(function(data) {
            if (data && !data.error && data.payment) {
                return data.payment;
            }

            if (data && data.redirectUrl) {
                window.location.href = data.redirectUrl;
            } else {
                onFailure(data && data.errorMessage);
            }

            return null;
        }).catch(function() {
            onFailure();

            return null;
        });
    };
    /* eslint-enable no-param-reassign */
}

/**
 * Inject the Checkout Web Components bundle as a classic script.
 * @param {Object} config The Flow configuration
 * @param {Object} selectors The container and error element selectors
 * @param {Function} onLoaded Called with the loader function once available
 * @param {Object} hooks The start() hooks
 */
function loadComponents(config, selectors, onLoaded, hooks) {
    var existing = document.getElementById(SCRIPT_ID);

    if (typeof window[LOADER_GLOBAL] === 'function') {
        onLoaded(window[LOADER_GLOBAL]);

        return;
    }

    if (existing) {
        existing.addEventListener('load', function() {
            onLoaded(window[LOADER_GLOBAL]);
        });

        return;
    }

    var script = document.createElement('script');

    script.id = SCRIPT_ID;
    script.src = config.componentsUrl;
    script.async = true;

    script.onload = function() {
        onLoaded(window[LOADER_GLOBAL]);
    };

    script.onerror = function() {
        showError(selectors, config.loadError);
        // So a later attempt loads it again
        document.head.removeChild(script);

        if (hooks.onFailed) {
            hooks.onFailed();
        }
    };

    document.head.appendChild(script);
}

/**
 * Mount the Flow component once the bundle has loaded.
 * @param {Function} loadCheckoutWebComponents The UMD loader function
 * @param {Object} config The Flow configuration
 * @param {Object} selectors The container and error element selectors
 * @param {Object} paymentSession The payment session created server side
 * @param {Object} hooks The start() hooks
 */
function mountFlow(loadCheckoutWebComponents, config, selectors, paymentSession, hooks) {
    var fail = function() {
        showError(selectors, config.loadError);

        if (hooks.onFailed) {
            hooks.onFailed();
        }
    };

    if (typeof loadCheckoutWebComponents !== 'function') {
        fail();

        return;
    }

    var options = {
        publicKey: config.publicKey,
        environment: config.environment,
        locale: config.locale,
        paymentSession: paymentSession,

        onReady: function() {
            clearError(selectors);
            setBusy(selectors, false);
        },

        onPaymentCompleted: function(component, paymentResponse) {
            clearError(selectors);
            completeOrder(config, selectors, paymentResponse && paymentResponse.id);
        },

        onError: function(component, error) {
            if (config.cardForm && config.orderNo) {
                // Declined, or not paid: the form is hidden by now. The server
                // gives the basket back and returns to the payment step
                window.location.href = config.failureUrl;

                return;
            }

            setBusy(selectors, false);

            if (config.cardForm) {
                showError(selectors, config.incompleteError);

                return;
            }

            showError(selectors, (error && error.message) || config.genericError);
        },
    };

    if (config.submitUrl) {
        addServerSubmit(options, config, selectors, hooks);
    }

    if (config.cardForm) {
        var onMethodChange = options.onChange;

        options.onChange = function(component) {
            if (onMethodChange) {
                onMethodChange(component);
            }

            if (component.isValid()) {
                clearError(selectors);
            }
        };
    }

    // The flag is a boolean in the checkout, and a string on the Flow page
    var matchStorefront = String(config.matchStorefront) === 'true';
    var appearance = flowTheme.mergeAppearance(
        matchStorefront ? flowTheme.readStorefront(document.querySelector(selectors.container)) : null,
        parseJson(config.appearance)
    );

    if (appearance) {
        options.appearance = appearance;
    }

    loadCheckoutWebComponents(options).then(function(checkout) {
        var flowComponent = config.cardForm
            ? checkout.create('flow', { showPayButton: false })
            : checkout.create('flow');
        var mount = function() {
            flowComponent.mount(selectors.container);

            if (hooks.onMounted) {
                hooks.onMounted(flowComponent);
            }
        };

        // isAvailable() is optional on the bundle; when it is there it tells
        // us up front that no configured payment method can be rendered.
        if (typeof flowComponent.isAvailable !== 'function') {
            mount();

            return null;
        }

        return flowComponent.isAvailable().then(function(isAvailable) {
            if (!isAvailable) {
                fail();

                return;
            }

            mount();
        });
    }).catch(fail);
}

/**
 * Load the bundle and mount Flow into the given container.
 * @param {Object} config The Flow configuration: componentsUrl, publicKey,
 *     environment, locale, appearance, matchStorefront, paymentSession (JSON string), orderNo,
 *     completeUrl, failureUrl, submitUrl, surchargeNotice and surchargeCategory
 *     (set only when the commercial card surcharge is on), csrfName, csrfToken, genericError and loadError
 * @param {Object} selectors Selectors of the container to mount into and of the
 *     element errors are shown in
 * @param {Object} [hooks] onMounted(component), onFailed() and
 *     onCommercialCard(isCommercial), used by the card form of the payment step
 * @returns {boolean} False when the configuration cannot be mounted
 */
function start(config, selectors, hooks) {
    if (!config || !config.componentsUrl || !document.querySelector(selectors.container)) {
        return false;
    }

    var paymentSession = parseJson(config.paymentSession);

    if (!paymentSession) {
        showError(selectors, config.loadError);

        return false;
    }

    loadComponents(config, selectors, function(loadCheckoutWebComponents) {
        mountFlow(loadCheckoutWebComponents, config, selectors, paymentSession, hooks || {});
    }, hooks || {});

    return true;
}

module.exports = {
    start: start,
};
