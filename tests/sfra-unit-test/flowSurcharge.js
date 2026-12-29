'use strict';

/**
 * Flow commercial card surcharge: the settings, the order line, the amount
 * submitted to Checkout.com, and the storefront callbacks.
 */

var assert = require('chai').assert;
var sinon = require('sinon');
var proxyquire = require('proxyquire').noCallThru().noPreserveCache();

var SFRA = '../../Cartridges/int_checkoutcom_sfra/cartridge';
var flowConfig = require(SFRA + '/config/ckoFlowConfig');
var phoneHelper = require(SFRA + '/scripts/helpers/phoneHelper');

var logger = { info: function() {}, warn: function() {}, error: function() {} };

/**
 * @param {number} value An amount
 * @returns {Object} A dw.value.Money fake
 */
function money(value) {
    return { available: true, value: value, getValue: function() { return value; } };
}

/**
 * @param {Array} items The items
 * @returns {Object} A dw.util.Collection fake
 */
function collection(items) {
    return {
        toArray: function() { return items; },
        iterator: function() {
            var index = 0;

            return { hasNext: function() { return index < items.length; }, next: function() { return items[index++]; } };
        },
    };
}

/**
 * @returns {Object} A GBP order fake: a product of 45.00 and shipping of 5.00
 */
function makeOrder() {
    var lines = [{
        getQuantityValue: function() { return 1; },
        getProratedPrice: function() { return money(45); },
        getAdjustedPrice: function() { return money(45); },
        getPriceValue: function() { return 45; },
        getProductName: function() { return 'Shirt'; },
        getProductID: function() { return 'P1'; },
        getProduct: function() { return null; },
    }];
    var total = 50;
    var transaction = { setAmount: sinon.spy() };

    return {
        transaction: transaction,
        addNote: sinon.spy(),
        getOrderNo: function() { return '00001'; },
        getCurrencyCode: function() { return 'GBP'; },
        getDefaultShipment: function() { return {}; },
        updateTotals: function() { total = lines.reduce(function(sum, line) { return sum + line.getPriceValue(); }, 5); },
        getTotalGrossPrice: function() { return money(total); },
        getAdjustedShippingTotalPrice: function() { return money(5); },
        getTotalTax: function() { return money(0); },
        getPaymentInstruments: function() { return collection([{ getPaymentTransaction: function() { return transaction; } }]); },
        getProductLineItems: function() { return collection(lines); },
        createProductLineItem: function(id) {
            var price = null;
            var line = {
                getProductID: function() { return id; },
                setProductName: sinon.spy(),
                setLineItemText: sinon.spy(),
                setPriceValue: function(value) { price = value; },
                getPriceValue: function() { return price; },
                updateTax: sinon.spy(),
            };

            lines.push(line);

            return line;
        },
        removeProductLineItem: function(line) { lines.splice(lines.indexOf(line), 1); },
    };
}

/**
 * @param {Object} prefs enabled, amount
 * @param {Object} [serviceResponse] The submit service response
 * @returns {Object} The helpers, and the submit service's calls
 */
function load(prefs, serviceResponse) {
    var values = { ckoFlowSurchargeEnabled: prefs.enabled, ckoFlowSurchargeAmount: prefs.amount, ckoFlowDisplayMode: prefs.mode, ckoFlowEnabled: true, ckoFlowMatchStorefront: prefs.match, ckoFlowPaymentMethods: prefs.methods };
    var ckoHelper = {
        getValue: function(id) { return values[id]; },
        getCkoFormatedValue: function(currency) { return currency === 'JPY' ? 1 : 100; },
        getFormattedPrice: function(value) { return (value * 100).toFixed(); },
        getAmount: function(order) { return (order.getTotalGrossPrice().getValue() * 100).toFixed(); },
        log: function() {},
        getLanguage: function() { return 'en-GB'; },
        getSiteName: function() { return 'Shop'; },
        getMetadata: function() { return {}; },
        get3Ds: function() { return { enabled: true }; },
        getReturnUrl: function(route, ref) { return 'https://shop.example/' + route + '/' + ref; },
    };
    var call = sinon.stub().returns(serviceResponse || { status: 'OK', object: { id: 'pay_1', status: 'Approved' } });
    var sandbox = sinon.stub().returns({ call: call });
    var flow = proxyquire(SFRA + '/scripts/helpers/flowHelper', {
        'dw/system/Logger': { getLogger: function() { return logger; } },
        'dw/value/Money': function(value, currency) { this.text = currency + ' ' + value.toFixed(2); },
        'dw/util/StringUtils': { formatMoney: function(value) { return value.text; } },
        'dw/system/Transaction': { wrap: function(fn) { return fn(); } },
        'dw/web/Resource': { msg: function(key) { return key; }, msgf: function(key, bundle, fallback, a, b) { return a + ' / ' + b; } },
        'dw/system/Site': {},
        'dw/order/TaxMgr': { TAX_POLICY_NET: 1, TAX_POLICY_GROSS: 0, getTaxationPolicy: function() { return 0; } },
        'dw/web/URLUtils': {},
        '*/cartridge/scripts/helpers/ckoHelper': ckoHelper,
        '*/cartridge/config/constants': {},
        '*/cartridge/config/ckoFlowConfig': flowConfig,
        '*/cartridge/scripts/services/flowSessions': { sandbox: sandbox },
        '*/cartridge/scripts/helpers/phoneHelper': phoneHelper,
    });

    return { flow: flow, call: call, service: sandbox };
}

/**
 * @param {Array} items Request items
 * @returns {number} Their total
 */
function sum(items) {
    return items.reduce(function(total, item) { return total + item.total_amount; }, 0);
}

describe('Flow surcharge: settings', function() {
    it('reads the percentage', function() {
        assert.equal(load({ enabled: true, amount: '2.8' }).flow.getSurchargePercentage(), 2.8);
        assert.equal(load({ enabled: true, amount: ' 3 ' }).flow.getSurchargePercentage(), 3);
    });

    it('is 0 when off or when the percentage is not valid', function() {
        assert.equal(load({ enabled: false, amount: '2.8' }).flow.getSurchargePercentage(), 0);
        ['', null, '0', '-1', '2,8', '2.8%', '101', '2.805', 'abc'].forEach(function(amount) {
            assert.equal(load({ enabled: true, amount: amount }).flow.getSurchargePercentage(), 0, String(amount));
        });
    });
});

describe('Flow surcharge: Business Manager validation', function() {
    it('saves exactly the values the cartridge applies, or an empty one', function() {
        var xml = require('fs').readFileSync(require('path').join(__dirname, '../../metadata/meta/system-object-definitions.xml'), 'utf8');
        var definition = xml.split('attribute-id="ckoFlowSurchargeAmount">')[1].split('</attribute-definition>')[0];
        var regex = new RegExp(/<regex>(.*)<\/regex>/.exec(definition)[1]);

        ['2.8', '0.5', '0.05', '3', '10', '99.99', '100', '100.00'].forEach(function(value) {
            assert.isTrue(regex.test(value), value);
            assert.equal(load({ enabled: true, amount: value }).flow.getSurchargePercentage(), Number(value));
        });
        ['2,8', '2.8%', '0', '0.00', '00', '-1', '100.01', '101', '2.805', '2.', '.5', 'abc', '2 8'].forEach(function(value) {
            assert.isFalse(regex.test(value), value);
            assert.equal(load({ enabled: true, amount: value }).flow.getSurchargePercentage(), 0, value);
        });
        assert.isTrue(regex.test(''));
    });
});

describe('Flow surcharge: calculation', function() {
    it('is the percentage of the order total, rounded to the currency', function() {
        var env = load({ enabled: true, amount: '2.8' });
        var calculate = function(total, currency) {
            var order = makeOrder();

            order.getTotalGrossPrice = function() { return money(total); };
            order.getCurrencyCode = function() { return currency; };

            return env.flow.calculateSurcharge(order);
        };

        assert.equal(calculate(100, 'GBP'), 2.8);
        assert.equal(calculate(19.99, 'GBP'), 0.56);
        assert.equal(calculate(1050, 'JPY'), 29);
    });

    it('is never calculated on a surcharge already applied', function() {
        var env = load({ enabled: true, amount: '2.8' });
        var order = makeOrder();

        env.flow.applySurcharge(order, 1.4);
        assert.equal(env.flow.calculateSurcharge(order), 1.4);
    });
});

describe('Flow surcharge: submit', function() {
    it('commercial card: the order and the submitted amount carry the surcharge, and the items add up', function() {
        var env = load({ enabled: true, amount: '2.8' });
        var order = makeOrder();
        var result = env.flow.submitPaymentSession(order, 'ps_1', 'DATA', 'COMMERCIAL');
        var request = env.call.firstCall.args[0];

        assert.equal(env.service.firstCall.args[1], '/ps_1/submit');
        assert.equal(request.amount, 5140);
        assert.equal(request.session_data, 'DATA');
        assert.equal(sum(request.items), 5140);
        assert.equal(order.getTotalGrossPrice().getValue(), 51.4);
        assert.equal(order.transaction.setAmount.firstCall.args[0].getValue(), 51.4);
        assert.deepEqual(result, { error: false, payment: { id: 'pay_1', status: 'Approved' } });
    });

    it('other cards and methods: the order total', function() {
        ['CONSUMER', '', undefined].forEach(function(category) {
            var env = load({ enabled: true, amount: '2.8' });

            env.flow.submitPaymentSession(makeOrder(), 'ps_1', 'DATA', category);
            assert.equal(env.call.firstCall.args[0].amount, 5000);
        });
    });

    it('is not trusted to the browser when the setting is off', function() {
        var env = load({ enabled: false, amount: '2.8' });

        env.flow.submitPaymentSession(makeOrder(), 'ps_1', 'DATA', 'COMMERCIAL');
        assert.equal(env.call.firstCall.args[0].amount, 5000);
    });

    it('retries: never added twice, and removed for a consumer card', function() {
        var env = load({ enabled: true, amount: '2.8' });
        var order = makeOrder();

        ['COMMERCIAL', 'COMMERCIAL', 'CONSUMER'].forEach(function(category) {
            env.flow.submitPaymentSession(order, 'ps_1', 'DATA', category);
        });

        assert.deepEqual(env.call.args.map(function(args) { return args[0].amount; }), [5140, 5140, 5000]);
        assert.equal(order.getTotalGrossPrice().getValue(), 50);
    });

    it('a session created after a surcharged attempt leaves the surcharge out', function() {
        var env = load({ enabled: true, amount: '2.8' });
        var order = makeOrder();

        env.flow.applySurcharge(order, 1.4);

        assert.equal(sum(env.flow.getItems(order)), 5000);
        assert.equal(env.flow.getSurchargeMinor(order), 140);
        assert.notProperty(env.flow.getLevelTwoProcessing(order), 'shipping_amount');
        assert.equal(env.flow.getSurchargeNotice(order), 'GBP 1.40 / GBP 51.40');
        assert.deepEqual(env.flow.getSurchargeSummary(order), {
            label: 'cko.flow.surcharge.label',
            amount: 'GBP 1.40',
            total: 'GBP 51.40',
            baseTotal: 'GBP 50.00',
        });
        assert.isNull(load({ enabled: false, amount: '2.8' }).flow.getSurchargeSummary(order));
    });

    it('a refused payment can be retried; a lost response is unverified', function() {
        var submit = function(response) {
            return load({ enabled: true, amount: '2.8' }, response).flow.submitPaymentSession(makeOrder(), 'ps_1', 'DATA', '');
        };

        assert.deepEqual(submit({ status: 'ERROR', error: 422 }), { error: true, unverified: false, payment: null });
        assert.isFalse(submit({ status: 'SERVICE_UNAVAILABLE', error: 0, unavailableReason: 'CIRCUIT_BROKEN' }).unverified);
        assert.isTrue(submit({ status: 'SERVICE_UNAVAILABLE', error: 0, unavailableReason: 'TIMEOUT' }).unverified);
        assert.isTrue(submit({ status: 'ERROR', error: 502 }).unverified);
    });
});

describe('Flow surcharge: order line', function() {
    it('is a product line of its own, named and without tax', function() {
        var env = load({ enabled: true, amount: '2.8' });
        var order = makeOrder();

        env.flow.applySurcharge(order, 1.4);

        var line = env.flow.getSurchargeLineItem(order);

        assert.equal(line.getProductID(), 'CKO_CARD_SURCHARGE');
        assert.isTrue(line.setProductName.calledWith('cko.flow.surcharge.label'));
        assert.isTrue(line.updateTax.calledWith(0));
    });

    it('is removed from a restored basket, even without a price', function() {
        var env = load({ enabled: true, amount: '2.8' });
        var basket = makeOrder();

        basket.createProductLineItem('CKO_CARD_SURCHARGE');
        env.flow.applySurcharge(basket, 0);

        assert.isNull(env.flow.getSurchargeLineItem(basket));
        assert.equal(basket.getProductLineItems().toArray().length, 1);
    });

    it('is listed with its price on order pages, and not counted as an item', function() {
        var Module = require('module');
        var path = require.resolve(SFRA + '/models/productLineItems');
        var lines = [
            { UUID: 'a', productID: 'P1', quantity: { value: 2 } },
            { UUID: 'b', productID: 'CKO_CARD_SURCHARGE', quantity: { value: 1 }, adjustedPrice: { text: 'GBP 1.40' } },
        ];
        var Base = function() {
            this.items = [{ UUID: 'a', priceTotal: { price: 'GBP 45.00' } }, { UUID: 'b', productName: 'Surcharge', noProduct: true }];
            this.totalQuantity = 3;
        };

        Base.getTotalQuantity = function() { return 3; };
        Module.prototype.superModule = Base;

        try {
            var Model = proxyquire(path, {
                '*/cartridge/scripts/util/collections': { forEach: function(items, fn) { items.forEach(fn); } },
                '*/cartridge/config/ckoFlowConfig': flowConfig,
                'dw/util/StringUtils': { formatMoney: function(value) { return value.text; } },
            });
            var model = new Model(lines, 'order');

            assert.equal(model.totalQuantity, 2);
            assert.deepEqual(model.items[1].priceTotal, { price: 'GBP 1.40' });
            assert.deepEqual(model.items[0], { UUID: 'a', priceTotal: { price: 'GBP 45.00' } });
            assert.equal(Model.getTotalQuantity, Base.getTotalQuantity);
        } finally {
            delete Module.prototype.superModule;
        }
    });
});

describe('Flow card form in the payment step: server', function() {
    /**
     * @param {string} mode The Flow Display Mode
     * @returns {Object} flowHelper, with the ckoHelper values the sessions need
     */
    function loadCard(mode) {
        var env = load({ enabled: true, amount: '2.8', mode: mode });

        env.flow.getSessionRequest = function() {
            return { amount: 1, customer: { email: 'a@b.c' }, billing: { address: {} }, success_url: 'https://ok/00001', processing: { order_id: '00001' }, risk: { enabled: true } };
        };

        return env;
    }

    /**
     * @param {Object} billing The billing address
     * @param {Object} shipping The shipping address
     * @returns {Object} A basket fake, without getOrderNo as in B2C Commerce
     */
    function makeBasket(billing, shipping) {
        var basket = makeOrder();

        delete basket.getOrderNo;
        basket.getUUID = function() { return 'basket-uuid'; };
        basket.getBillingAddress = function() { return billing; };
        basket.getDefaultShipment = function() {
            return { getShippingAddress: function() { return shipping; }, getShippingLineItems: function() { return collection([]); } };
        };

        return basket;
    }

    var address = function(country, phone) {
        return {
            getCountryCode: function() { return { value: country, getValue: function() { return country; } }; },
            getPhone: function() { return phone; },
        };
    };

    it('is on only for its own display mode, and falls back to inline', function() {
        assert.isTrue(loadCard({ value: 'card' }).flow.isCardDisplay());
        assert.isTrue(loadCard({ value: 'card' }).flow.isInlineDisplay());
        assert.isFalse(loadCard({ value: 'inline' }).flow.isCardDisplay());
        assert.isFalse(loadCard(null).flow.isCardDisplay());
        assert.isTrue(loadCard(null).flow.isInlineDisplay());
        assert.isFalse(loadCard({ value: 'page' }).flow.isInlineDisplay());
    });

    it('creates a cards only session from the basket, with the shipping country until there is a billing address', function() {
        var env = loadCard('card');

        env.flow.createCardSession(makeBasket(null, address('GB')));

        var request = env.call.firstCall.args[0];

        assert.equal(request.amount, 5000);
        assert.equal(request.reference, 'basket-uuid');
        assert.equal(request.billing.address.country, 'GB');
        assert.deepEqual(request.enabled_payment_methods, ['card']);
        assert.isFalse(request.risk.enabled);
    });

    it('adds the redirect methods the merchant listed, and no method that needs the form or its own button', function() {
        var methods = function(list) { return load({ methods: list }).flow.getCardDisplayMethods(); };

        assert.deepEqual(methods('card, ideal,bancontact'), ['card', 'ideal', 'bancontact']);
        assert.deepEqual(methods('ideal'), ['card', 'ideal']);
        assert.deepEqual(methods('card,applepay,googlepay,paypal,klarna,blik,wechatpay'), ['card']);
        assert.deepEqual(methods(''), ['card']);
    });

    it('sends the shopper\'s email and phone, which Remember Me needs', function() {
        var env = loadCard('card');
        var basket = makeBasket(address('GB', '020 7946 0000'), address('FR', '01 23 45 67 89'));

        basket.customerEmail = 'shopper@example.com';
        env.flow.createCardSession(basket);

        assert.deepEqual(env.call.firstCall.args[0].customer, {
            email: 'shopper@example.com',
            phone: { country_code: '+44', number: '2079460000' },
        });
    });

    it('sends the shipping phone when the billing address has none', function() {
        var env = loadCard('card');
        var basket = makeBasket(address('GB', null), address('FR', '01 23 45 67 89'));

        basket.customerEmail = 'shopper@example.com';
        env.flow.createCardSession(basket);

        assert.deepEqual(env.call.firstCall.args[0].customer.phone, { country_code: '+33', number: '123456789' });
    });

    it('leaves the customer out when the basket has no email or phone', function() {
        var env = loadCard('card');
        var basket = makeBasket(null, address('GB'));

        basket.customerEmail = null;
        env.flow.createCardSession(basket);

        assert.notProperty(env.call.firstCall.args[0], 'customer');
    });

    it('creates no session for a basket without an address', function() {
        var env = loadCard('card');

        assert.isTrue(env.flow.createCardSession(makeBasket(null, null)).error);
        assert.isFalse(env.call.called);
    });

    it('submits what the order fixes, and only fields the submit call accepts', function() {
        var env = loadCard('card');

        env.flow.submitPaymentSession(makeOrder(), 'ps_1', 'DATA', 'COMMERCIAL', true);

        var request = env.call.firstCall.args[0];

        assert.equal(request.amount, 5140);
        assert.equal(request.reference, '00001');
        assert.equal(request.success_url, 'https://ok/00001');
        assert.equal(request.customer.email, 'a@b.c');
        assert.notProperty(request, 'processing');
        assert.notProperty(request, 'risk');
    });
});

describe('Flow surcharge: the card charged decides, not the browser', function() {
    var env = load({ enabled: true, amount: '2.8' });
    var isCorrect = function(applied, source) {
        var order = makeOrder();

        env.flow.applySurcharge(order, applied);

        return env.flow.isSurchargeCorrect(order, { id: 'pay_1', source: source });
    };

    it('refuses a commercial card without the surcharge, and a consumer card with it', function() {
        assert.isTrue(isCorrect(1.4, { card_category: 'Commercial' }));
        assert.isTrue(isCorrect(0, { card_category: 'CONSUMER' }));
        assert.isFalse(isCorrect(0, { card_category: 'COMMERCIAL' }));
        assert.isFalse(isCorrect(1.4, { card_category: 'CONSUMER' }));
    });

    it('wallets never carry it; other methods and unknown categories are left alone', function() {
        assert.isTrue(isCorrect(0, { card_category: 'COMMERCIAL', card_wallet_type: 'applepay' }));
        assert.isFalse(isCorrect(1.4, { card_category: 'COMMERCIAL', card_wallet_type: 'applepay' }));
        assert.isTrue(isCorrect(0, { type: 'paypal' }));
        assert.isTrue(isCorrect(1.4, { type: 'card' }));
    });

    it('checks nothing when the setting is off', function() {
        var off = load({ enabled: false, amount: '2.8' });

        assert.isTrue(off.flow.isSurchargeCorrect(makeOrder(), { id: 'pay_1', source: { card_category: 'COMMERCIAL' } }));
    });
});

describe('Flow surcharge: storefront callbacks', function() {
    var options;
    var posted;
    var reply;
    var notice;

    /**
     * @param {string} submitUrl The CKOFlow-Submit URL, empty when the surcharge is off
     */
    function start(submitUrl) {
        var element = function() {
            return { classList: { add: function() {}, remove: function() {}, toggle: function() {} }, setAttribute: function() {} };
        };
        var container = element();

        container.parentNode = { insertBefore: function(node) { notice = node; } };
        notice = null;
        posted = [];
        reply = { error: false, payment: { id: 'pay_1', status: 'Approved' } };
        global.document = {
            getElementById: function() { return null; },
            createElement: element,
            querySelector: function(selector) {
                if (selector === '.cko-flow-surcharge') { return notice; }

                return selector === '#c' ? container : null;
            },
        };
        global.window = {
            URLSearchParams: URLSearchParams,
            atob: function(value) { return Buffer.from(value, 'base64').toString('binary'); },
            location: {},
            fetch: function(url, request) {
                posted.push(new URLSearchParams(request.body));

                return Promise.resolve({ json: function() { return reply; } });
            },
            CheckoutWebComponents: function(value) {
                options = value;

                return new Promise(function() {});
            },
        };
        require(SFRA + '/client/default/js/flow/flowComponent').start({
            componentsUrl: 'x',
            paymentSession: '{"id":"ps_1"}',
            orderNo: '00001',
            submitUrl: submitUrl,
            surchargeNotice: 'Surcharge',
            surchargeCategory: 'COMMERCIAL',
            csrfName: 'csrf_token',
            csrfToken: 't',
        }, { container: '#c', error: '#e' });
    }

    /**
     * @param {Object} payload The payment Flow submits
     * @returns {Promise} The handleSubmit result
     */
    function submit(payload) {
        return options.handleSubmit({}, { session_data: Buffer.from(JSON.stringify(payload)).toString('base64') });
    }

    afterEach(function() {
        delete global.window;
        delete global.document;
    });

    it('leaves Flow to submit the payment when the surcharge is off', function() {
        start('');
        assert.notProperty(options, 'handleSubmit');
        assert.notProperty(options, 'onCardBinChanged');
    });

    it('shows the surcharge for a commercial card, and hides it for another one', function() {
        start('/submit');
        options.onCardBinChanged({}, { bin: '42424242', card_category: 'COMMERCIAL' });
        assert.equal(notice.textContent, 'Surcharge');
        options.onCardBinChanged({}, { bin: '55555555', card_category: 'CONSUMER' });
        assert.equal(notice.textContent, '');
    });

    it('hides the surcharge while another method is chosen, and shows it again for the card', function() {
        start('/submit');
        options.onChange({ selectedType: 'card' });
        assert.isNull(notice);
        options.onCardBinChanged({}, { bin: '42424242', card_category: 'COMMERCIAL' });
        options.onChange({ selectedType: 'ideal' });
        assert.equal(notice.textContent, '');
        options.onChange({ selectedType: 'card' });
        assert.equal(notice.textContent, 'Surcharge');
    });

    it('sends the category of the card submitted, and returns the Checkout.com response unmodified', function() {
        start('/submit');
        options.onCardBinChanged({}, { bin: '424242', card_category: 'Commercial' });

        return submit({ type: 'card', card_metadata: { bin: '42424242' } }).then(function(result) {
            assert.equal(posted[0].get('cardCategory'), 'COMMERCIAL');
            assert.equal(posted[0].get('csrf_token'), 't');
            assert.equal(result, reply.payment);
        });
    });

    it('a wallet is not surcharged after a commercial card was typed', function() {
        start('/submit');
        options.onCardBinChanged({}, { bin: '42424242', card_category: 'COMMERCIAL' });

        return submit({ type: 'googlepay' }).then(function() {
            assert.equal(posted[0].get('cardCategory'), '');
        });
    });

    it('sends the shopper on when the payment is unverified', function() {
        start('/submit');
        reply = { error: true, redirectUrl: '/unverified' };

        return submit({ type: 'card' }).then(function(result) {
            assert.isNull(result);
            assert.equal(global.window.location.href, '/unverified');
        });
    });

    it('matches the storefront style unless the merchant turned it off', function() {
        assert.isTrue(load({ match: true }).flow.isStorefrontMatched());
        assert.isTrue(load({ match: null }).flow.isStorefrontMatched());
        assert.isFalse(load({ match: false }).flow.isStorefrontMatched());
    });
});
