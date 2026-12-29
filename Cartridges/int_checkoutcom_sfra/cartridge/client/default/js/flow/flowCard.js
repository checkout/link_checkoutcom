'use strict';

/**
 * Checkout.com Flow card form in the payment step (Flow Display Mode: card).
 * It can also offer methods that redirect the shopper, such as iDEAL: Flow opens
 * their page when the form is submitted, although the form is hidden by then.
 *
 * The card is entered in the payment step, but only paid when the shopper
 * places the order: "Next: Place Order" checks the form, which stays mounted
 * (SFRA only hides the payment step), and Place Order creates the order and
 * then submits the form through CKOFlow-Submit.
 *
 * Without a complete form when the order is placed (it could not be loaded, or
 * the page was reloaded on the review step), Flow is mounted below the payment
 * summary as in the inline mode, so the order can always be paid for.
 */
var flowComponent = require('./flowComponent');
var flowInline = require('./flowInline');

var PANEL = '#cko-flow-card';

var SELECTORS = {
    container: '#cko-flow-card-container',
    error: '#cko-flow-card-error',
};

var state = 'none'; // none, loading, ready, failed
var form = null;
var config = null;
var commercialCard = false;
var shownSummary = null; // The surcharge in the order summary
var surchargeRequest = 0;

/**
 * @returns {boolean} True when the shopper is paying with the Flow card form
 */
function isActive() {
    return $(PANEL).length > 0 && $('.flow-tab').hasClass('active');
}

/**
 * Take the surcharge out of the order summary. The total is only put back when
 * it is still the one written here: SFRA may have refreshed it since.
 */
function clearSummary() {
    var $total = $('.grand-total-sum');

    $('.cko-flow-surcharge-line').remove();

    if (shownSummary && $total.first().text() === shownSummary.total) {
        $total.text(shownSummary.baseTotal);
    }

    shownSummary = null;
}

/**
 * Add the surcharge to the order summary, as a line above the total.
 * @param {Object} summary The label, amount, total and baseTotal, from the server
 */
function showSummary(summary) {
    var $total = $('.grand-total-sum');
    var $label = $('<p>').addClass('order-receipt-label').append($('<span>').text(summary.label));
    var $amount = $('<p>').addClass('text-right').append($('<span>').text(summary.amount));

    clearSummary();

    $('<div>').addClass('row leading-lines cko-flow-surcharge-line')
        .append($('<div>').addClass('col-6 start-lines').append($label))
        .append($('<div>').addClass('col-6 end-lines').append($amount))
        .insertBefore($total.closest('.grand-total'));

    $total.text(summary.total);
    shownSummary = summary;
}

/**
 * Hide the surcharge, and ignore any answer still on its way.
 */
function hideSurcharge() {
    surchargeRequest += 1;
    $('.cko-flow-surcharge').addClass('d-none');
    clearSummary();
}

/**
 * Tell the shopper about the surcharge, above the button of the step.
 * @param {string} text The message, from the server
 */
function showNotice(text) {
    var $notice = $('.cko-flow-surcharge');

    if (!$notice.length) {
        $notice = $('<div>').attr('role', 'status').addClass('alert alert-info cko-flow-surcharge').prependTo('.next-step-button');
    }

    $notice.text(text).removeClass('d-none');
}

/**
 * Show or hide the surcharge of a commercial card, in the payment and review
 * steps. The amounts are the server's, for the basket as it is now. When they
 * cannot be read, the shopper is still told of the surcharge, as a percentage.
 * @param {boolean} [isRetry] The amounts could not be read a moment ago
 */
function updateSurcharge(isRetry) {
    if (!commercialCard || !isActive()) {
        hideSurcharge();

        return;
    }

    surchargeRequest += 1;

    var request = surchargeRequest;

    $.ajax({
        url: config.surchargeUrl,
        method: 'GET',
        dataType: 'json',
        success: function(data) {
            // A later card, tab or basket change has its own answer
            if (request !== surchargeRequest) {
                return;
            }

            if (!data || !data.notice || !data.summary) {
                hideSurcharge();

                return;
            }

            showNotice(data.notice);
            showSummary(data.summary);
        },
        error: function() {
            if (request !== surchargeRequest) {
                return;
            }

            // The amounts shown may be of an earlier basket
            clearSummary();
            showNotice(config.surchargeFallbackNotice);

            if (isRetry !== true) {
                updateSurcharge(true);
            }
        },
    });
}

/**
 * Create the payment session and mount the card form, once.
 */
function load() {
    if (!isActive() || state === 'loading' || state === 'ready') {
        return;
    }

    var csrf = flowInline.getCsrfToken();
    var data = {};
    var fail = function() {
        state = 'failed';
        $(SELECTORS.error).text($(PANEL).data('load-error')).removeClass('d-none');
    };

    state = 'loading';
    data[csrf.name] = csrf.value;

    $.ajax({
        url: $(PANEL).data('session-url'),
        method: 'POST',
        data: data,
        dataType: 'json',
        success: function(response) {
            if (!response || response.error || !response.ckoFlow) {
                fail();

                return;
            }

            config = flowInline.toComponentConfig(response.ckoFlow);

            var started = flowComponent.start(config, SELECTORS, {
                onMounted: function(component) {
                    form = component;
                    state = 'ready';
                },
                onFailed: fail,
                onCommercialCard: function(isCommercial) {
                    commercialCard = isCommercial;
                    updateSurcharge();
                },
            });

            if (!started) {
                fail();
            }
        },
        error: fail,
    });
}

/**
 * Check the card form before the review step, and show what is missing.
 * @returns {boolean} False when the shopper has to complete the form first
 */
function validate() {
    // A form that could not be loaded does not block the checkout: Flow is
    // then mounted after the order is placed
    if (!isActive() || state === 'failed' || (form && form.isValid())) {
        return true;
    }

    if (form) {
        // Flow marks the incomplete fields. It cannot pay here: without an
        // order the submission is dropped (flowComponent, handleSubmit)
        form.submit();
    }

    $(SELECTORS.error).text($(PANEL).data('incomplete-error')).removeClass('d-none');

    return false;
}

/**
 * Pay for the order just created with the card form.
 * @param {Object} placeOrderData The CheckoutServices-PlaceOrder response
 * @returns {boolean} False when the card form cannot pay for it
 */
function submit(placeOrderData) {
    if (!placeOrderData.flowCard || !form || !form.isValid()) {
        // The card is entered again in the inline form, which has its own notice
        commercialCard = false;
        hideSurcharge();

        return false;
    }

    // The order the form pays for, and where the shopper goes if it does not
    config.orderNo = placeOrderData.flowCard.orderNo;
    config.failureUrl = placeOrderData.flowCard.failureUrl;

    flowInline.lockCheckout();

    if ($.fn.spinner) {
        $('#checkout-main').spinner().start();
    }

    var giveUp = function() {
        // The server looks for a payment first: only without one is the order
        // failed and the basket restored
        window.location.href = config.failureUrl;
    };

    form.submit().then(function() {
        // Flow stopped before submitting the payment (the card was not tokenized, for example)
        if (!config.submitted) {
            giveUp();
        }
    }, giveUp);

    return true;
}

/**
 * Mount the form whenever the shopper is in the payment step with the Flow tab.
 */
function init() {
    var checkout = document.getElementById('checkout-main');

    if (!checkout || !$(PANEL).length) {
        return;
    }

    var onStage = function() {
        if (checkout.getAttribute('data-checkout-stage') === 'payment') {
            load();
        }
    };

    new window.MutationObserver(onStage).observe(checkout, { attributes: true, attributeFilter: ['data-checkout-stage'] });

    // After the other handlers of the click, which select the tab
    $('body').on('click', '.payment-options .nav-item', function() {
        setTimeout(function() {
            onStage();
            updateSurcharge();
        }, 0);
    });

    // The total may have changed (shipping method, coupon)
    $('body').on('checkout:updateCheckoutView', function() {
        updateSurcharge();
    });

    onStage();
}

module.exports = {
    init: init,
    validate: validate,
    submit: submit,
};
