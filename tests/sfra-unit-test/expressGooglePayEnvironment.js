'use strict';

var assert = require('chai').assert;
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var SCRIPTS = path.join(__dirname, '../../Cartridges/int_checkoutcom_sfra/cartridge/static/default/js/');

/**
 * Click the express Google Pay button of a script and record what it gives Google
 * @param {string} file The script
 * @param {string} prefix The id prefix of the page's inputs
 * @param {string} environment The value of the environment setting
 * @returns {Object} The client's options and the prefetched payment request
 */
function click(file, prefix, environment) {
    var values = {};
    values[prefix + 'GooglePayEnvironment'] = environment;
    values[prefix + 'GooglePayMerchantId'] = 'BCR2DN4T';
    values[prefix + 'GooglePayMerchantName'] = 'My Store';
    values[prefix + 'GooglePayCurrency'] = 'GBP';

    var seen = {};
    var handlers = [];

    var jQuery = function (selector) {
        var id = String(selector).replace(/^\[id="|"\]$|^#/g, '');
        var element = {
            length: 0,
            val: function () { return id in values ? values[id] : ''; },
            first: function () { return element; },
            ready: function () {},
            click: function (handler) { handlers.push(handler); },
            on: function (event, handler) { handlers.push(handler); }
        };
        return element;
    };
    jQuery.trim = function (value) { return String(value).trim(); };
    jQuery.ajax = function (options) {
        if (options.url === 'ckoCreateBasketForPDP') options.success({ success: true });
    };

    var thenable = {
        then: function (callback) { callback({ result: true }); return thenable; },
        catch: function () { return thenable; }
    };

    var context = {
        jQuery: jQuery,
        $: jQuery,
        console: console,
        setTimeout: setTimeout,
        document: {
            getElementById: function (id) { return { value: id }; },
            addEventListener: function (event, handler) { handler(); }
        },
        google: {
            payments: {
                api: {
                    PaymentsClient: function (options) {
                        seen.client = options;
                        this.isReadyToPay = function () { return thenable; };
                        this.prefetchPaymentData = function (request) { seen.request = request; };
                        this.loadPaymentData = function () { return thenable; };
                    }
                }
            }
        }
    };
    context.window = context;

    vm.runInNewContext(fs.readFileSync(SCRIPTS + file, 'utf8'), context);
    if (!handlers.length) context.launchGooglePay();
    handlers[0]({ target: { className: 'minicart-google-pay-button' } });

    return seen;
}

describe('Express Google Pay buttons: environment and merchant', function () {
    [
        ['pdpExpressGooglePay.js', 'cko'],
        ['expressGooglepay.js', 'cko'],
        ['minicartExpressGooglePay.js', 'ckoMiniCart']
    ].forEach(function (script) {
        describe(script[0], function () {
            it('follows the environment setting', function () {
                assert.equal(click(script[0], script[1], 'PRODUCTION').client.environment, 'PRODUCTION');
                assert.equal(click(script[0], script[1], 'TEST').client.environment, 'TEST');
            });

            it('stays in test when the setting has no value', function () {
                assert.equal(click(script[0], script[1], '').client.environment, 'TEST');
                assert.equal(click(script[0], script[1], 'null').client.environment, 'TEST');
            });

            it('sends the store name and the merchant ID with the payment request', function () {
                var request = click(script[0], script[1], 'PRODUCTION').request;

                assert.equal(request.merchantInfo.merchantName, 'My Store');
                assert.equal(request.merchantInfo.merchantId, 'BCR2DN4T');
            });
        });
    });
});
