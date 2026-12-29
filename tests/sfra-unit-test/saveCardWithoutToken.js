'use strict';

/**
 * Saving a card while paying with the SFRA card form: when Checkout.com gives no
 * token for the card, the payment goes on and the card is not saved.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();

var SFRA = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var PaymentInstrument = { METHOD_CREDIT_CARD: 'CREDIT_CARD' };
var Transaction = { wrap: function(fn) { return fn(); } };
var PAID = { id: 'pay_1', source: { id: 'src_1', bin: '424242' } };

function field(value) {
    return { value: value, htmlName: 'field' };
}

function loadProcessor(gatewayResponse, logger, channel, request) {
    return proxyquire(SFRA + '/scripts/hooks/payment/processor/CHECKOUTCOM_CARD', {
        server: { forms: { getForm: function() {
            return { clear: function() {}, cardOwner: {}, cardNumber: {}, cardType: {}, expirationMonth: {}, expirationYear: {} };
        } } },
        '*/cartridge/scripts/util/collections': {},
        'dw/order/PaymentInstrument': PaymentInstrument,
        'dw/order/PaymentMgr': {
            getPaymentCard: function() { return { verify: function() { return { error: false }; } }; },
            getPaymentMethod: function() {
                return { getApplicablePaymentCards: function() { return { contains: function() { return true; } }; } };
            },
        },
        'dw/order/PaymentStatusCodes': {},
        'dw/web/Resource': { msg: function(key) { return key; } },
        'dw/system/Transaction': Transaction,
        'dw/system/Logger': { getLogger: function() { return logger || { error: function() {} }; } },
        'dw/system/Site': { getCurrent: function() { return { getDefaultCurrency: function() { return 'GBP'; } }; } },
        '*/cartridge/scripts/helpers/ckoHelper': {
            getValue: function(id) { return id === 'ckoProcessingChannelId' ? channel : 'sandbox'; },
            getBillingDescriptor: function() { return {}; },
            gatewayClientRequest: request || function() { return gatewayResponse; },
        },
        '*/cartridge/scripts/helpers/orderGuard': {},
        '*/cartridge/scripts/helpers/cardHelper': { holdSecurityCode: function() {} },
        '*/cartridge/config/constants': { CKO_PROCESSING_CHANNEL_ID: 'ckoProcessingChannelId' },
    });
}

function handle(gatewayResponse) {
    var instrument = { custom: {}, setCreditCardToken: sinon.spy() };

    ['Holder', 'Number', 'Type', 'ExpirationMonth', 'ExpirationYear'].forEach(function(name) {
        instrument['setCreditCard' + name] = function() {};
    });

    var result = loadProcessor(gatewayResponse).Handle({
        billingAddress: { fullName: 'A B' },
        removeAllPaymentInstruments: function() {},
        createPaymentInstrument: function() { return instrument; },
        getCustomerEmail: function() { return 'a@b.c'; },
    }, {
        cardNumber: field('4242424242424242'),
        securityCode: field('100'),
        expirationMonth: field(12),
        expirationYear: field(2030),
        cardType: field('Visa'),
        saveCard: field(true),
    }, 'CREDIT_CARD', { currentCustomer: { raw: { registered: false } }, geolocation: {} });

    return { result: result, instrument: instrument };
}

describe('Saving a card when Checkout.com gives no token', function() {
    // undefined and 0: no answer; an object without a source: a pending payment
    [400, 401, 403, 422, 500, 0, undefined, { id: 'pay_1', status: 'Pending' }].forEach(function(response) {
        it('pays without saving the card: ' + JSON.stringify(response), function() {
            var logger = { error: sinon.spy() };

            assert.isNull(loadProcessor(response, logger).createToken({ cardNumber: '4242424242424242' }));
            assert.isTrue(logger.error.calledOnce);
            assert.notInclude(JSON.stringify(logger.error.firstCall.args), '4242');

            var env = handle(response);

            assert.isFalse(env.result.error);
            assert.isFalse(env.instrument.setCreditCardToken.called);
        });
    });

    it('keeps the token when there is one', function() {
        var env = handle(PAID);

        assert.isFalse(env.result.error);
        assert.isTrue(env.instrument.setCreditCardToken.calledOnceWithExactly('src_1'));
        assert.equal(JSON.parse(env.instrument.custom.ckoPaymentData).cardBin, '424242');
    });

    it('asks for the token on the processing channel, only when one is set', function() {
        var request = sinon.stub().returns(PAID);

        loadProcessor(null, null, 'pc_1', request).createToken({ cardNumber: '4242424242424242' });
        loadProcessor(null, null, null, request).createToken({ cardNumber: '4242424242424242' });
        assert.equal(request.firstCall.args[1].processing_channel_id, 'pc_1');
        assert.notProperty(request.secondCall.args[1], 'processing_channel_id');
    });

    describe('wallet', function() {
        function save(token) {
            var stored = { custom: {}, setCreditCardToken: sinon.spy() };

            ['Holder', 'Number', 'Type', 'ExpirationMonth', 'ExpirationYear'].forEach(function(name) {
                stored['setCreditCard' + name] = function() {};
            });

            var wallet = { createPaymentInstrument: sinon.stub().returns(stored) };
            var path = require.resolve(SFRA + '/scripts/checkout/checkoutHelpers');
            var Module = require('module');

            // SFCC's module.superModule, the base cartridge's own helpers
            Module.prototype.superModule = {};

            try {
                var helpers = proxyquire(path, {
                    'dw/order/PaymentInstrument': PaymentInstrument,
                    'dw/order/PaymentMgr': { getPaymentMethod: function() { return { getPaymentProcessor: function() { return { ID: 'CHECKOUTCOM_CARD' }; } }; } },
                    'dw/system/Transaction': Transaction,
                    'dw/system/HookMgr': { callHook: function() { return token; } },
                    'dw/order/OrderMgr': {},
                    '*/cartridge/scripts/helpers/ckoHelper': {},
                    '*/cartridge/scripts/helpers/orderGuard': {},
                    '*/cartridge/config/constants': {},
                });
                var result = helpers.savePaymentInstrumentToWallet({
                    paymentInformation: {
                        cardNumber: field('4242424242424242'), cardType: field('Visa'), expirationMonth: field(12), expirationYear: field(2030),
                    },
                }, {
                    billingAddress: { fullName: 'A B' },
                    getPaymentInstruments: function() { return [{ getCreditCardToken: function() { return null; }, custom: {} }]; },
                    getCustomerEmail: function() { return 'a@b.c'; },
                }, { getProfile: function() { return { getWallet: function() { return wallet; } }; } });

                return { result: result, stored: stored, wallet: wallet };
            } finally {
                delete Module.prototype.superModule;
            }
        }

        it('stores no card without a token', function() {
            var env = save(null);

            assert.isNull(env.result);
            assert.isFalse(env.wallet.createPaymentInstrument.called);
        });

        it('stores the card with its token', function() {
            var env = save({ sourceId: 'src_1', bin: '424242' });

            assert.equal(env.result, env.stored);
            assert.isTrue(env.stored.setCreditCardToken.calledOnceWithExactly('src_1'));
            assert.equal(env.stored.custom.ckoCreditCardBin, '424242');
        });
    });
});

describe('Card payment request: processing channel', function() {
    var originalSession;

    beforeEach(function() {
        originalSession = global.session;
        global.session = { privacy: {} };
    });

    afterEach(function() {
        global.session = originalSession;
    });

    /**
     * @param {string|null} channel The Processing channel ID setting
     * @returns {Object} The request sent to POST /payments
     */
    function build(channel) {
        // Read once per payment
        global.session.privacy.ckoCardSecurityCode = '100';

        var order = {
            totalGrossPrice: { value: 10 },
            getCurrencyCode: function() { return 'GBP'; },
            getBillingAddress: function() { return null; },
        };
        var none = function() { return {}; };
        var cardHelper = proxyquire(SFRA + '/scripts/helpers/cardHelper', {
            'dw/order/OrderMgr': { getOrder: function() { return order; } },
            'dw/web/URLUtils': {},
            'dw/system/Site': { getCurrent: function() { return { getCustomPreferenceValue: function() { return false; } }; } },
            '*/cartridge/scripts/helpers/ckoHelper': {
                getValue: function(id) { return id === 'ckoProcessingChannelId' ? channel : false; },
                getHost: function() { return ''; },
                formatCustomerIP: none,
                getCustomer: none,
                isMadaCard: function() { return false; },
                getMetadata: none,
                getMetadataString: function() { return ''; },
                getFormattedPrice: function() { return '1000'; },
                getBillingDescriptor: none,
                getShipping: none,
                get3Ds: none,
                getReturnUrl: function() { return 'https://shop.example'; },
            },
            '*/cartridge/config/constants': { CKO_PROCESSING_CHANNEL_ID: 'ckoProcessingChannelId' },
        });

        return cardHelper.buildRequest('00001', {
            custom: { ckoPaymentData: '{}' }, creditCardNumber: '4242424242424242',
        }, 'CHECKOUTCOM_CARD');
    }

    it('is sent when it is set', function() {
        assert.equal(build('pc_1').processing_channel_id, 'pc_1');
    });

    it('is left out when it is not', function() {
        assert.notProperty(build(null), 'processing_channel_id');
        assert.notProperty(build(''), 'processing_channel_id');
    });
});
