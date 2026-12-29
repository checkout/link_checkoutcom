
'use strict';

var paymentContextID;

/**
 * Shows error message when paypal express checkout payment failed
 * @param {string} message - Error message returned
 */
function showError(message) {
    var defaultErrorMessage = 'Payment via PayPal is unavailable at this time; please try again later or select a different payment method';
    $('.pdp-paypal-error').remove();
    var errorHtml = '<div class="pdp-paypal-error collapse">'
                            + '<div class="alert alert-danger alert-dismissible valid-cart-error fade show" role="alert">'
                                + '<button type="button" class="close" data-dismiss="alert" aria-label="Close">'
                                    + '<span aria-hidden="true">&times;</span>'
                                + '</button>'
                                + (message || defaultErrorMessage)
                            + '</div>'
                        + '</div>';
    $('#maincontent').prepend(errorHtml);
    $('.pdp-paypal-error').show('fast', function() {
        setTimeout(function() {
            jQuery('.pdp-paypal-error').hide('fast');
        }, 7000);
    });
    $('html, body').animate({
        scrollTop: $('.pdp-paypal-error').offset().top,
    }, 200);
}

/**
 * The CSRF token of the shopper's own session. The one in the page can belong to
 * another session (product pages are cached), and SFRA logs the shopper out for it.
 * @returns {string} The token
 */
function getCsrfToken() {
    var token = $('input[name="csrf_token"]').val();
    var url = $('.ckoTokenUrl').first().val();
    if (url) {
        $.ajax({
            type: 'GET',
            url: url,
            async: false,
            cache: false,
            dataType: 'json',
            success: function(response) {
                token = (response && response.token) || token;
            },
        });
    }
    return token;
}

/**
 * Create a PayPal Order Context from the basket records.Shipping details are ignored
 * @return {Object} - Payment Context records returned in API.
 */
function createPayPalOrder() {
    var csrfToken = getCsrfToken();
    var paymentContext;
    $.ajax({
        type: 'POST',
        url: $('#payPalCreateOrderUrl').val(),
        async: false,
        data: {
            getFromFile: 'get_from_file',
            csrf_token: csrfToken,
        },
        success: function(response) {
            paymentContext = response;
            if (!response || response.error) {
                showError(response && response.message);
            }
        },
        error: function(e) {
            console.log(e);
            showError();
        },
    });
    return paymentContext;
}

/**
 * On Payment Approval trigger express payment controller endpoint
 * @param {string} paymentContextId - payment Context ID
 */
function onApprovePayPalOrder(paymentContextId) {
    var csrfToken = getCsrfToken();
    $.spinner().start();
    $.ajax({
        type: 'POST',
        url: $('#ckoPayPalExpressCheckout').val(),
        dataType: 'json',
        data: {
            paymentContextId: paymentContextId,
            csrf_token: csrfToken,
        },
        success: function(response) {
            if (response && response.redirectUrl) {
                location.href = response.redirectUrl;
            } else if (!response || response.error || !response.continueUrl) {
                // A form without an address would post to the current page
                showError(response && (response.message || response.errorMessage));
            } else {
                var redirect = $('<form>').appendTo(document.body)
                    .attr({
                        method: 'POST',
                        action: response.continueUrl,
                    });
                $('<input>').appendTo(redirect)
                    .attr({
                        name: 'orderID',
                        value: response.orderID,
                    });
                $('<input>').appendTo(redirect)
                    .attr({
                        name: 'orderToken',
                        value: response.orderToken,
                    });
                redirect.submit();
            }
            $.spinner().stop();
        },
        error: function(e) {
            console.log(e);
            showError();
            $.spinner().stop();
        },
    });
}

/**
 * Call PayPal Express Order Approval Function
 */
function onApprove() {
    onApprovePayPalOrder(paymentContextID);
}

/**
 * Calls PayPal express Create Order API Route
 * @return {Object} - order_id returned from api response
 */
function createOrder() {
    var paymentContext = createPayPalOrder();
    paymentContextID = paymentContext ? paymentContext.id : '';
    return paymentContext.partner_metadata.order_id;
}

/**
 * The style of an express button: the merchant's Button Style setting, at the height
 * of the other express buttons (expressButtons.css) when it sets none. A setting that
 * is not valid JSON is ignored, so the button still shows.
 * @param {string} page - pdp, cart or minicart
 * @returns {Object} The style for PayPal
 */
function getButtonStyle(page) {
    var config = $('.paypal-dynamic-button-block').attr('data-paypal-button-config');

    var style = null;

    try {
        style = config ? JSON.parse(config)[page] : null;
    } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('The PayPal Button Style setting is not valid JSON: default style used.');
    }

    return Object.assign({ height: 45 }, style);
}

/**
 * Render PayPal Button on load in cart
 */
function renderPayPalButtons() {
    if ($('#paypal-button-container-cart').length > 0 && paypal_sdk && $('#paypal-button-container-cart').attr('data-show-paypal') !== 'false') {
        $('#paypal-button-container-cart').attr('data-show-paypal', 'false');
        paypal_sdk.Buttons({
            createOrder: createOrder,
            onApprove: onApprove,
            style: getButtonStyle('cart'),
        }).render('#paypal-button-container-cart');
    }
}

renderPayPalButtons();

module.exports = {
    getCsrfToken: getCsrfToken,
    getButtonStyle: getButtonStyle,
    createPayPalOrder: createPayPalOrder,
    onApprovePayPalOrder: onApprovePayPalOrder,
    showError: showError,
};
