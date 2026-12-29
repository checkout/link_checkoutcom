'use strict';

var assert = require('chai').assert;
var fs = require('fs');
var path = require('path');

var CARTRIDGE = path.join(__dirname, '../../Cartridges/int_checkoutcom_sfra/cartridge');

describe('Browser calls to CSRF protected routes', function() {
    var original$ = global.$;

    afterEach(function() {
        global.$ = original$;
    });

    it('the PayPal button of the checkout sends the token, or SFRA would log the shopper out', function() {
        var file = path.join(CARTRIDGE, 'client/default/js/initPayPalButton.js');
        var request;

        global.$ = function(selector) {
            return {
                val: function() { return selector.indexOf('csrf_token') !== -1 ? 'TOKEN' : 'https://shop.example/CreateOrder'; },
            };
        };
        global.$.ajax = function(options) { request = options; };

        delete require.cache[require.resolve(file)];
        require(file).createPayPalOrder();

        assert.equal(request.type, 'POST');
        assert.deepEqual(request.data, { csrf_token: 'TOKEN' });
    });

    describe('express PayPal buttons', function() {
        var file = path.join(CARTRIDGE, 'client/default/js/paypal/expressPaypal.js');
        var originals;
        var requests;
        var shown;
        var submitted;

        /**
         * Load the button code over a page whose own token is another session's.
         * @param {Object} answer What PayPal-ExpressCheckout answers
         * @returns {Object} The module
         */
        function load(answer) {
            var element = {
                length: 0,
                val: function() { return undefined; },
                first: function() { return this; },
                attr: function(values) { if (values && values.action) { submitted.push(values.action); } return this; },
                offset: function() { return { top: 0 }; },
                submit: function() {},
            };
            ['appendTo', 'remove', 'show', 'hide', 'animate', 'prepend'].forEach(function(name) {
                element[name] = function(html) { if (name === 'prepend') { shown.push(html); } return this; };
            });
            global.$ = function(selector) {
                var values = { '.ckoTokenUrl': '/token', '#payPalCreateOrderUrl': '/create', '#ckoPayPalExpressCheckout': '/express', 'input[name="csrf_token"]': 'CACHED' };

                return Object.assign({}, element, { val: function() { return values[selector]; } });
            };
            global.$.spinner = function() { return { start: function() {}, stop: function() {} }; };
            global.$.ajax = function(options) {
                requests.push(options);
                options.success(options.url === '/token' ? { token: 'FRESH' } : answer);
            };
            global.document = {};
            global.location = {};
            delete require.cache[require.resolve(file)];

            return require(file);
        }

        beforeEach(function() {
            originals = { document: global.document, location: global.location };
            requests = [];
            shown = [];
            submitted = [];
        });

        afterEach(function() {
            global.document = originals.document;
            global.location = originals.location;
        });

        it('have the height of the other express buttons, unless the Button Style setting says otherwise', function() {
            var button = load({});
            var withConfig = function(config) {
                global.$ = function() { return { attr: function() { return config; } }; };
            };

            withConfig(undefined);
            assert.deepEqual(button.getButtonStyle('pdp'), { height: 45 });

            withConfig(JSON.stringify({ pdp: { color: 'blue' }, cart: { height: 30, shape: 'pill' } }));
            assert.deepEqual(button.getButtonStyle('pdp'), { height: 45, color: 'blue' });
            assert.deepEqual(button.getButtonStyle('cart'), { height: 30, shape: 'pill' });
            assert.deepEqual(button.getButtonStyle('minicart'), { height: 45 });

            var warn = console.warn;
            console.warn = function() {};

            try {
                withConfig('{ pdp: not JSON');
                assert.deepEqual(button.getButtonStyle('pdp'), { height: 45 });
            } finally {
                console.warn = warn;
            }
        });

        it('send a token of the shopper\'s own session, not the one of the cached page', function() {
            var button = load({ error: false, continueUrl: '/confirm' });
            button.createPayPalOrder();
            button.onApprovePayPalOrder('pct_1');
            var posts = requests.filter(function(r) { return r.type === 'POST'; });

            assert.deepEqual(posts.map(function(r) { return r.data.csrf_token; }), ['FRESH', 'FRESH']);
            assert.deepEqual(submitted, ['/confirm']);
        });

        it('show why the payment was refused, and never post to the current page', function() {
            load({ error: true, errorMessage: 'refused' }).onApprovePayPalOrder('pct_1');

            assert.lengthOf(submitted, 0);
            assert.include(shown[0], 'refused');
        });

        it('follow a redirect', function() {
            load({ error: true, redirectUrl: '/error' }).onApprovePayPalOrder('pct_1');

            assert.equal(global.location.href, '/error');
            assert.lengthOf(submitted, 0);
        });
    });

    it('both Cartes Bancaires card checks send the token', function() {
        var checkout = fs.readFileSync(path.join(CARTRIDGE, 'static/default/js/checkoutcom.js'), 'utf8');
        var savedCards = fs.readFileSync(path.join(CARTRIDGE, 'client/default/js/paymentInstruments/paymentInstruments.js'), 'utf8');

        assert.match(checkout, /xhr\.send\("cardBin=" \+ n \+ "&csrf_token="/);
        assert.match(savedCards, /cardBin: cardBin,\s+\/\/[^\n]*\n\s+csrf_token:/);
    });
});
