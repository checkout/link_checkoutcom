'use strict';

var assert = require('chai').assert;

var theme = require('../../Cartridges/int_checkoutcom_sfra/cartridge/client/default/js/flow/flowTheme');

/**
 * @param {Object} values The styles that differ from the default ones
 * @returns {Object} Computed styles, the way a browser gives them
 */
function style(values) {
    var result = {
        backgroundColor: 'rgba(0, 0, 0, 0)',
        color: 'rgb(33, 37, 41)',
        fontFamily: 'Dosis, sans-serif',
        fontSize: '16px',
        fontWeight: '400',
        letterSpacing: 'normal',
        lineHeight: '24px',
        borderTopLeftRadius: '4px',
    };

    ['Top', 'Right', 'Bottom', 'Left'].forEach(function(side) {
        result['border' + side + 'Width'] = '1px';
        result['border' + side + 'Color'] = 'rgb(206, 212, 218)';
    });

    return Object.assign(result, values);
}

describe('Flow storefront style', function() {
    var originalWindow = global.window;
    var originalDocument = global.document;
    var styles;
    var parent;
    var container;

    beforeEach(function() {
        styles = {
            parent: style({ backgroundColor: 'rgb(255, 255, 255)' }),
            container: style(),
            'form-control': style({ backgroundColor: 'rgb(255, 255, 255)' }),
            'form-control-label': style({ fontWeight: '600' }),
            'btn btn-primary btn-block': style({ backgroundColor: 'rgb(0, 112, 210)', color: 'rgb(255, 255, 255)' }),
            'text-muted': style({ color: 'rgb(108, 117, 125)' }),
            'invalid-feedback': style({ color: 'rgb(194, 57, 52)' }),
            card: style({ borderTopColor: 'rgba(0, 0, 0, 0.125)' }),
            '': style({ fontFamily: 'Sofia' }),
        };

        /**
         * @returns {Object} A minimal page element
         */
        function element() {
            return {
                nodeType: 1,
                style: {},
                children: [],
                setAttribute: function() {},
                appendChild: function(child) { this.children.push(child); child.parentNode = this; }, // eslint-disable-line no-param-reassign
                removeChild: function(child) { this.children.splice(this.children.indexOf(child), 1); },
            };
        }

        parent = element();
        parent.className = 'parent';
        container = element();
        container.className = 'container';
        parent.appendChild(container);
        global.document = { createElement: element };
        global.window = { getComputedStyle: function(target) { return styles[target.className]; } };
    });

    afterEach(function() {
        global.window = originalWindow;
        global.document = originalDocument;
    });

    it('takes the colours, fonts and borders of the storefront', function() {
        var result = theme.readStorefront(container);

        assert.equal(result.colorBackground, '#FFFFFF');
        assert.equal(result.colorPrimary, '#212529');
        assert.equal(result.colorSecondary, '#6C757D');
        assert.equal(result.colorAction, '#0070D2');
        assert.equal(result.colorInverse, '#FFFFFF');
        assert.equal(result.colorError, '#C23934');
        assert.equal(result.colorBorder, '#DFDFDF');
        assert.equal(result.colorFormBorder, '#CED4DA');
        assert.equal(result.borderWidthTop, '1px');
        assert.deepEqual(result.borderRadius, ['4px', '4px']);
        assert.deepEqual(result.label, { fontFamily: 'Dosis, sans-serif', fontSize: '16px', lineHeight: '24px', fontWeight: 600 });
        assert.equal(result.subheading.fontFamily, 'Sofia, sans-serif');
    });

    it('leaves nothing on the page', function() {
        theme.readStorefront(container);

        assert.deepEqual(parent.children, [container]);
    });

    it('keeps the text readable on a dark page with white fields', function() {
        styles.parent.backgroundColor = 'rgb(17, 17, 17)';
        styles.container.color = 'rgb(255, 255, 255)';

        var result = theme.readStorefront(container);

        assert.equal(result.colorPrimary, '#FFFFFF');
        assert.equal(result.colorFormBackground, '#111111');
        assert.notProperty(result, 'colorBorder');
    });

    it('leaves the page colours to Flow when the background cannot be the real one', function() {
        styles.container.color = 'rgb(250, 250, 250)';

        var result = theme.readStorefront(container);

        ['colorBackground', 'colorPrimary', 'colorFormBackground', 'colorSecondary'].forEach(function(key) {
            assert.notProperty(result, key);
        });
        assert.equal(result.colorAction, '#0070D2');
    });

    it('takes the brand colour of an outline button from its text', function() {
        styles['btn btn-primary btn-block'] = style({ color: 'rgb(0, 90, 60)' });

        var result = theme.readStorefront(container);

        assert.equal(result.colorAction, '#005A3C');
        assert.equal(result.colorInverse, '#FFFFFF');
    });

    it('keeps the button colours of the storefront when their contrast is low, as in SFRA', function() {
        styles['btn btn-primary btn-block'].backgroundColor = 'rgb(0, 161, 224)';

        var result = theme.readStorefront(container);

        assert.equal(result.colorAction, '#00A1E0');
        assert.equal(result.colorInverse, '#FFFFFF');
    });

    it('leaves the button colours to Flow when they are a gradient', function() {
        styles['btn btn-primary btn-block'] = style({ color: 'rgb(255, 255, 255)' });

        assert.notProperty(theme.readStorefront(container), 'colorAction');
    });

    it('supports fields with only a bottom border, and pill buttons', function() {
        ['Top', 'Right', 'Left'].forEach(function(side) { styles['form-control']['border' + side + 'Width'] = '0px'; });
        styles['btn btn-primary btn-block'].borderTopLeftRadius = '999px';

        var result = theme.readStorefront(container);

        assert.equal(result.borderWidthTop, '0px');
        assert.equal(result.borderWidthBottom, '1px');
        assert.deepEqual(result.borderRadius, ['4px', '24px']);
    });

    it('does not take a borderless style that would hide the fields', function() {
        ['Top', 'Right', 'Bottom', 'Left'].forEach(function(side) { styles['form-control']['border' + side + 'Width'] = '0px'; });

        assert.notProperty(theme.readStorefront(container), 'borderWidthTop');
    });

    it('adds a fallback only to a font list without one', function() {
        styles['form-control'].fontFamily = 'Dosis, sans-serif, "Noto Color Emoji"';
        styles['form-control-label'].fontFamily = '"Brand"';

        var result = theme.readStorefront(container);

        assert.equal(result.input.fontFamily, 'Dosis, sans-serif, "Noto Color Emoji"');
        assert.equal(result.label.fontFamily, '"Brand", sans-serif');
    });

    it('gives null, and cleans up, when the styles cannot be read', function() {
        global.window.getComputedStyle = function() { throw new Error('blocked'); };

        assert.isNull(theme.readStorefront(container));
        assert.deepEqual(parent.children, [container]);
        assert.isNull(theme.readStorefront(null));
    });

    it('puts the configured appearance on top, value by value', function() {
        var storefront = theme.readStorefront(container);
        var result = theme.mergeAppearance(storefront, { colorAction: '#000000', borderWidth: '2px', button: { fontSize: '18px' } });

        assert.equal(result.colorAction, '#000000');
        assert.equal(result.colorPrimary, '#212529');
        assert.equal(result.button.fontSize, '18px');
        assert.equal(result.button.fontFamily, 'Dosis, sans-serif');
        assert.equal(result.borderWidth, '2px');
        assert.notProperty(result, 'borderWidthTop');
    });

    it('gives only the configured appearance, or none, when it is off', function() {
        assert.deepEqual(theme.mergeAppearance(null, { colorAction: '#000000' }), { colorAction: '#000000' });
        assert.isNull(theme.mergeAppearance(null, null));
    });
});
