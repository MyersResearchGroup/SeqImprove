import { showNotification } from "@mantine/notifications"
import { Text, List } from "@mantine/core"
import React from "react"

export function getSearchParams() {
    return new Proxy(
        new URLSearchParams(window.location.search),
        {
            get: (searchParams, prop) => searchParams.get(prop),
        }
    )
}

export function toTitleCase(text) {
    return text.toLowerCase()
        .replaceAll("_", " ")
        .split(" ")
        .map((s) => s.charAt(0).toUpperCase() + s.substring(1))
        .join(" ")
}


/*
    Colors
*/

export function getColor(theme, color, level = 3) {
    return theme.colors[color]?.[level] ?? extraPalettes.get(color)?.[level] ?? color
}

// sequence highlights read theme names as CSS colors; extra colors use a light shade
export function getHighlightColor(color) {
    return extraPalettes.get(color)?.[3] ?? color
}

export function generateCyclicalColors(themeColors, amount, level) {
    const result = []

    for (let index = 0; index < amount; index++) {
        const colorName = index < colorCycle.length ?
            colorCycle[index] :
            extraColor(index - colorCycle.length)
        result.push(
            level == null ?
                colorName :
                getColor({ colors: themeColors }, colorName, level)
        )
    }

    return result
}

const colorCycle = ["pink", "yellow", "teal", "indigo", "red", "lime", "cyan", "violet", "orange", "green", "blue", "grape"]

// shades for colors past the theme cycle, keyed by their base (shade 6) color
const extraPalettes = new Map()
const extraLightness = [95, 90, 84, 78, 64, 50, 40, 34, 28, 22]

// golden-angle hue steps keep each extra color distinct from the ones before it
function extraColor(index) {
    const hue = ((40 + index * 137.508) % 360).toFixed(2)
    const palette = extraLightness.map(lightness => `hsl(${hue}, 70%, ${lightness}%)`)
    extraPalettes.set(palette[6], palette)
    return palette[6]
}

// Error handling

export function showErrorNotification(title, message) {
    // handle array messages by converting them to a formatted React component
    const formattedMessage = Array.isArray(message) 
        ? React.createElement('div', null, 
            message.map((line, index) => {
                if (line === "") {
                    return React.createElement('div', { 
                        key: index, 
                        style: { marginBottom: "8px" } 
                    });
                } else if (line.startsWith("• ")) {
                    return React.createElement(Text, { 
                        key: index, 
                        style: { marginLeft: "16px", marginBottom: "4px" } 
                    }, line);
                } else {
                    return React.createElement(Text, { 
                        key: index, 
                        style: { marginBottom: "4px" } 
                    }, line);
                }
            })
        )
        : message;

    showNotification({
        title,
        color: "red",
        message: formattedMessage,
        autoClose: false,
    });
}

export function showWarningNotification(title, message) {
    showNotification({
        title,
        color: "orange",
        message,
        autoClose: false,
    });
}


export function showNotificationSuccess(title, message) {
    showNotification({
        title,
        color: "green",
        message,
        autoClose: true,
    });
}

export function showServerErrorNotification() {
    showNotification({
        title: "Failed to load resource",
        color: "red",
        message: "This is probably an issue with our servers. Sorry!",
        autoClose: false,
    });
}

/**
 * An SBOL-compliant displayId: letters, digits and underscores only, and it
 * may not start with a digit. Shared by the upload form (where the displayId is
 * entered) and anything that validates one afterwards.
 */
export function validDisplayID(displayID) {
    return !!displayID?.match(/^[a-z_]\w*$/i);
}
