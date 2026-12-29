'use strict';

/**
 * Checkout.com Flow storefront theme.
 *
 * Builds the Flow appearance option from the storefront's own styles, so the
 * form matches the store without any configuration. The styles are read from
 * hidden elements that carry the standard SFRA classes, added for a moment next
 * to the Flow container. That works the same in every display mode, even where
 * the page has no field or button of its own.
 *
 * A style that cannot be read, or that would make Flow hard to read, is left
 * out, and Flow uses its default for it. The Flow Appearance JSON from Business
 * Manager goes on top of the result.
 */

var FONT_KEYS = ['button', 'footnote', 'input', 'label', 'subheading'];
var SIDES = ['Top', 'Right', 'Bottom', 'Left'];

// The lowest contrast accepted between a text and its background
var MIN_TEXT_CONTRAST = 3;

// The button colours are a pair the storefront already uses, often under 3 (white on
// the light blue of SFRA is 2.9). Lower than this, they were not read right
var MIN_BUTTON_CONTRAST = 1.5;

// Under this contrast two colours look the same
var MIN_VISIBLE_CONTRAST = 1.1;

// Flow uses the button radius for the box around the form too, so a pill button
// (999px) is limited to what still looks right on the box
var MAX_BUTTON_RADIUS = 24;

/**
 * Parse a computed colour.
 * @param {string} value The colour, as rgb() or rgba()
 * @returns {Array|null} Red, green, blue and alpha, or null
 */
function parseColor(value) {
    var match = /^rgba?\(([^)]+)\)$/.exec(value || '');
    var parts = match ? match[1].split(/[\s,/]+/).map(parseFloat) : [];

    if (parts.length < 3 || parts.some(Number.isNaN)) {
        return null;
    }

    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
}

/**
 * Put a colour on top of an opaque one.
 * @param {Array|null} color The colour, which may be transparent
 * @param {Array|null} background The opaque colour behind it
 * @returns {Array|null} The opaque colour the shopper sees, or null
 */
function blend(color, background) {
    if (!color || !background) {
        return null;
    }

    return [0, 1, 2].map(function(i) {
        return Math.round((color[i] * color[3]) + (background[i] * (1 - color[3])));
    }).concat(1);
}

/**
 * Write a colour in the #RRGGBB format Flow documents.
 * @param {Array} color The opaque colour
 * @returns {string} The colour
 */
function toHex(color) {
    return '#' + color.slice(0, 3).map(function(channel) {
        return ('0' + channel.toString(16)).slice(-2);
    }).join('').toUpperCase();
}

/**
 * Get the WCAG relative luminance of a colour.
 * @param {Array} color The opaque colour
 * @returns {number} The luminance, from 0 to 1
 */
function getLuminance(color) {
    var channels = color.slice(0, 3).map(function(channel) {
        var value = channel / 255;

        return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4); // eslint-disable-line prefer-exponentiation-operator
    });

    return (0.2126 * channels[0]) + (0.7152 * channels[1]) + (0.0722 * channels[2]);
}

/**
 * Check that two colours can be told apart.
 * @param {Array|null} first An opaque colour
 * @param {Array|null} second An opaque colour
 * @param {number} minimum The lowest WCAG contrast ratio accepted
 * @returns {boolean} True when both are known and their contrast is enough
 */
function hasContrast(first, second, minimum) {
    if (!first || !second) {
        return false;
    }

    var a = getLuminance(first);
    var b = getLuminance(second);

    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= minimum;
}

/**
 * Get the background the shopper sees behind an element.
 * @param {Element} element The element
 * @returns {Array|null} The opaque colour, or null when it cannot be read
 */
function getPageBackground(element) {
    var layers = [];
    var current = element;

    while (current && current.nodeType === 1) {
        var color = parseColor(window.getComputedStyle(current).backgroundColor);

        if (!color) {
            return null;
        }

        layers.push(color);

        if (color[3] === 1) {
            break;
        }

        current = current.parentNode;
    }

    // Browsers paint the page white when nothing else does
    return layers.reduceRight(function(background, layer) {
        return blend(layer, background);
    }, [255, 255, 255, 1]);
}

/**
 * Build a Flow font object from computed styles.
 * @param {CSSStyleDeclaration} style The computed styles
 * @returns {Object} The font object, without the values that cannot be read
 */
function getFont(style) {
    var font = {};
    var family = style.fontFamily;
    var weight = parseInt(style.fontWeight, 10);

    if (family) {
        // Card fields cannot use the web fonts of the store: they need a fallback
        font.fontFamily = /(^|,)\s*(sans-serif|serif|monospace|cursive|fantasy)\s*(,|$)/.test(family)
            ? family
            : family + ', sans-serif';
    }

    if (parseFloat(style.fontSize) > 0) {
        font.fontSize = style.fontSize;
        // The Flow line heights are fixed, and would be too low for a bigger font
        font.lineHeight = parseFloat(style.lineHeight) > 0 ? style.lineHeight : '1.2';
    }

    if (weight) {
        font.fontWeight = weight;
    }

    if (/px$/.test(style.letterSpacing)) {
        font.letterSpacing = style.letterSpacing;
    }

    return font;
}

/**
 * Get the corner radius of an element.
 * @param {CSSStyleDeclaration} style The computed styles
 * @returns {number|null} The radius in pixels, or null
 */
function getRadius(style) {
    return /^[\d.]+px$/.test(style.borderTopLeftRadius) ? parseFloat(style.borderTopLeftRadius) : null;
}

/**
 * Add the page and field colours. They depend on each other: Flow uses one text
 * colour for the page and for what the shopper types in the fields.
 * @param {Object} appearance The appearance to add to
 * @param {Object} styles The computed styles by element
 * @param {Array|null} background The page background
 */
function addPageColors(appearance, styles, background) {
    var text = blend(parseColor(styles.text.color), background);

    // Also the case of a background image: the colour behind it says nothing
    if (!hasContrast(text, background, MIN_TEXT_CONTRAST)) {
        return;
    }

    var field = blend(parseColor(styles.input.backgroundColor), background);
    var secondary = blend(parseColor(styles.secondary.color), background);
    var error = blend(parseColor(styles.error.color), background);
    var box = blend(parseColor(styles.box.borderTopColor), background);
    var result = appearance;

    if (!hasContrast(text, field, MIN_TEXT_CONTRAST)) {
        // Such as a dark page with white fields
        field = background;
    }

    result.colorBackground = toHex(background);
    result.colorPrimary = toHex(text);
    result.colorFormBackground = toHex(field);
    result.colorSecondary = toHex(
        hasContrast(secondary, background, MIN_TEXT_CONTRAST) ? secondary : text
    );

    if (hasContrast(error, background, MIN_TEXT_CONTRAST)) {
        result.colorError = toHex(error);
    }

    if (parseFloat(styles.box.borderTopWidth) > 0 && hasContrast(box, background, MIN_VISIBLE_CONTRAST)) {
        result.colorBorder = toHex(box);
    }

    var visibleSides = SIDES.filter(function(side) {
        return parseFloat(styles.input['border' + side + 'Width']) > 0;
    });
    var border = visibleSides.length
        ? blend(parseColor(styles.input['border' + visibleSides[0] + 'Color']), background)
        : null;

    // Fields must stay visible, by their border or by their background
    if (hasContrast(border, background, MIN_VISIBLE_CONTRAST)
        || hasContrast(field, background, MIN_VISIBLE_CONTRAST)) {
        if (border) {
            result.colorFormBorder = toHex(border);
        }

        SIDES.forEach(function(side) {
            result['borderWidth' + side] = styles.input['border' + side + 'Width'];
        });
    }
}

/**
 * Add the colours of the main button, which Flow also uses for what is selected.
 * @param {Object} appearance The appearance to add to
 * @param {CSSStyleDeclaration} style The computed styles of the button
 * @param {Array|null} background The page background
 */
function addActionColors(appearance, style, background) {
    var action = blend(parseColor(style.backgroundColor), background);
    var inverse = blend(parseColor(style.color), action);
    var result = appearance;

    if (action && !hasContrast(action, background, MIN_VISIBLE_CONTRAST)) {
        // An outline button: its text has the colour of the brand
        action = inverse;
        inverse = background;
    }

    if (!hasContrast(action, inverse, MIN_BUTTON_CONTRAST)) {
        return;
    }

    result.colorAction = toHex(action);
    result.colorInverse = toHex(inverse);
    // As transparent as the outline Flow has by default
    result.colorOutline = 'rgba(' + action.slice(0, 3).join(', ') + ', 0.4)';
}

/**
 * Add a hidden element to read styles from.
 * @param {Element} parent The parent element
 * @param {string} tag The tag name
 * @param {string} className The classes
 * @returns {CSSStyleDeclaration} The computed styles, live while it is on the page
 */
function addSample(parent, tag, className) {
    var element = document.createElement(tag);

    element.className = className;

    if (tag === 'button') {
        element.type = 'button';
    }

    parent.appendChild(element);

    return window.getComputedStyle(element);
}

/**
 * Build the Flow appearance from the styles of the storefront.
 * @param {Element} container The element Flow is mounted in
 * @returns {Object|null} The appearance, or null when the styles cannot be read
 */
function readStorefront(container) {
    var samples = document.createElement('div');

    samples.setAttribute('aria-hidden', 'true');
    samples.style.cssText = 'position:absolute;visibility:hidden;height:0;overflow:hidden;';

    try {
        container.parentNode.appendChild(samples);

        var styles = {
            text: window.getComputedStyle(container),
            input: addSample(samples, 'input', 'form-control'),
            label: addSample(samples, 'label', 'form-control-label'),
            button: addSample(samples, 'button', 'btn btn-primary btn-block'),
            secondary: addSample(samples, 'span', 'text-muted'),
            error: addSample(samples, 'div', 'invalid-feedback'),
            box: addSample(samples, 'div', 'card'),
            heading: addSample(samples, 'h4', ''),
        };
        var background = getPageBackground(container);
        var fieldRadius = getRadius(styles.input);
        var buttonRadius = getRadius(styles.button);
        var appearance = {
            button: getFont(styles.button),
            input: getFont(styles.input),
            label: getFont(styles.label),
            footnote: { fontFamily: getFont(styles.text).fontFamily },
            subheading: { fontFamily: getFont(styles.heading).fontFamily },
        };

        addPageColors(appearance, styles, background);
        addActionColors(appearance, styles.button, background);

        if (fieldRadius !== null && buttonRadius !== null) {
            appearance.borderRadius = [
                fieldRadius + 'px',
                Math.min(buttonRadius, MAX_BUTTON_RADIUS) + 'px',
            ];
        }

        return appearance;
    } catch (e) {
        // The look of the form must never stop a payment
        return null;
    } finally {
        if (samples.parentNode) {
            samples.parentNode.removeChild(samples);
        }
    }
}

/**
 * Put the merchant's appearance on top of the storefront's. Fonts are merged
 * value by value, so changing the size of a font keeps its family.
 * @param {Object|null} storefront The appearance read from the storefront
 * @param {Object|null} custom The appearance configured in Business Manager
 * @returns {Object|null} The appearance for Flow, or null for the Flow defaults
 */
function mergeAppearance(storefront, custom) {
    if (!storefront || !custom) {
        return custom || storefront;
    }

    var result = Object.assign({}, storefront);

    if (custom.borderWidth !== undefined) {
        // The width of a side wins over the width for all sides
        SIDES.forEach(function(side) {
            delete result['borderWidth' + side];
        });
    }

    Object.assign(result, custom);

    FONT_KEYS.forEach(function(key) {
        if (storefront[key] && custom[key]) {
            result[key] = Object.assign({}, storefront[key], custom[key]);
        }
    });

    return result;
}

module.exports = {
    readStorefront: readStorefront,
    mergeAppearance: mergeAppearance,
};
