'use strict';

/**
 * Checkout page scripts when the card payment method is disabled (Flow used on
 * its own): the page has no card form and no APM tab, and must still work.
 */

var assert = require('chai').assert;
var fs = require('fs');
var path = require('path');
var sinon = require('sinon');
var vm = require('vm');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();

var SFRA = '../../Cartridges/int_checkoutcom_sfra/cartridge';

describe('Checkout page without the card form', function() {
    var base;
    var update;
    var handle;

    /**
     * @param {number} cardFields How many card number fields the page has
     * @returns {Object} The cartridge's billing module
     */
    function load(cardFields) {
        global.$ = function() { return { length: cardFields }; };
        update = sinon.spy();
        handle = sinon.spy();
        base = { methods: { validateAndUpdateBillingPaymentInstrument: update }, handleCreditCardNumber: handle };

        return proxyquire(SFRA + '/client/default/js/checkout/billing', { 'base/checkout/billing': base, '../klarna': {} });
    }

    afterEach(function() {
        delete global.$;
    });

    it('never touches the card fields when there are none', function() {
        var billing = load(0);

        billing.handleCreditCardNumber();
        billing.methods.validateAndUpdateBillingPaymentInstrument({});
        assert.isFalse(update.called);
        assert.isFalse(handle.called);
    });

    it('keeps the SFRA behaviour when the card form is there', function() {
        var billing = load(1);
        var order = {};

        billing.handleCreditCardNumber();
        billing.methods.validateAndUpdateBillingPaymentInstrument(order);
        assert.isTrue(update.calledOnce);
        assert.equal(update.firstCall.args[0], order);
        assert.isTrue(handle.calledOnce);
    });

    it('asks for the APM filter only when the APM tab is there', function() {
        var requested = [];
        var url;
        var context = vm.createContext({
            document: { addEventListener: function() {} },
            $: function() { return { val: function() { return url; } }; },
            XMLHttpRequest: function() {
                this.open = function(method, target) { requested.push(target); };
                this.send = function() {};
            },
        });

        vm.runInContext(fs.readFileSync(path.join(__dirname, SFRA, 'static/default/js/apm.js'), 'utf8'), context);
        context.filterApm();
        url = '/CKOMain-GetApmFilter';
        context.filterApm();
        assert.deepEqual(requested, ['/CKOMain-GetApmFilter']);
    });
});
