import { ActionIcon, Box, Group, ScrollArea, Text, TextInput, Tooltip } from '@mantine/core'
import { getHotkeyHandler } from '@mantine/hooks'
import React, { useState } from 'react'
import { FaPlus, FaTimes } from 'react-icons/fa'
import { checkSource, httpUrl, pubMedId, SourcePredicates } from '../modules/sources'
import { useStore } from '../modules/store'
import FormSection from './FormSection'
import TextLink from './TextLink'

export default function References() {

    // store state
    const sources = useStore(s => s.document.root.sources, sameSources)
    const addSource = useStore(s => s.addSource)
    const removeSource = useStore(s => s.removeSource)

    // controlled text input state
    const [textInput, setTextInput] = useState("")
    const [error, setError] = useState(false)

    // submit handler
    const handleSubmit = () => {
        const { source, error } = checkSource(textInput, sources)
        if (error) {
            setError(error)
            return
        }

        addSource(source)
        setTextInput("")
        setError(false)
    }

    return (
        <FormSection title="Sources">
            {/* Display added sources */}
            {sources.length > 0 && (
                <ScrollArea styles={scrollAreaStyles}>
                    <Box sx={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 16 }}>
                        {sources.map(source => (
                            <SourceItem
                                key={source.predicate + source.literal + source.value}
                                source={source}
                                onRemove={() => removeSource(source)}
                            />
                        ))}
                    </Box>
                </ScrollArea>
            )}
            
            {/* Input for adding new sources */}
            <TextInput
                value={textInput}
                onChange={event => {
                    setTextInput(event.currentTarget.value)
                    if (error) setError(false)
                }}
                placeholder="Enter a PubMed ID, DOI or URL"
                rightSection={<ActionIcon onClick={handleSubmit}>
                    <FaPlus />
                </ActionIcon>}
                onKeyDown={getHotkeyHandler([
                    ["Enter", handleSubmit],
                    ["Escape", () => {
                        setTextInput("")
                        setError(false)
                    }]
                ])}
                error={error}
            />
        </FormSection>
    )
}

/**
 * Component for displaying a single source
 */
function SourceItem({ source, onRemove }) {
    const { predicate, value } = source
    const isPubMed = predicate == SourcePredicates.PubMedId
    // a loaded file can hold any scheme here (javascript:, file:), so only http(s) gets a link,
    // and a PubMed ID only links when it's a number PubMed can open (0012345 opens as 12345)
    const pmid = isPubMed ? pubMedId(value) : null
    const href = isPubMed
        ? pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : undefined
        : httpUrl(value) ? value : undefined
    const displayText = isPubMed
        ? `PubMed: ${value}`
        : value.startsWith('https://doi.org/') ? `DOI: ${decodeForDisplay(value.slice(16))}` : value

    return (
        <Group noWrap spacing="xs" sx={theme => ({
            padding: "8px 12px",
            border: "1px solid " + theme.colors.gray[3],
            borderRadius: 8,
            backgroundColor: theme.colors.gray[0],
            "&:hover": {
                borderColor: theme.colors.gray[5],
                backgroundColor: theme.colors.gray[1],
            }
        })}>
            <Box sx={{ flexGrow: 1 }}>
                {href
                    ? <TextLink href={href} color="blue" size="sm">{displayText}</TextLink>
                    : <Text size="sm">{displayText}</Text>}
            </Box>
            <Tooltip label="Remove source" withArrow position="left">
                <ActionIcon 
                    color="red" 
                    size="sm" 
                    onClick={onRemove}
                    sx={{ flexShrink: 0 }}
                >
                    <FaTimes />
                </ActionIcon>
            </Tooltip>
        </Group>
    )
}

// a DOI is stored percent-encoded where a URI can't hold it (a SICI DOI's <, >, ;), so it's
// shown the way it was typed; a value that won't decode is shown as stored
function decodeForDisplay(text) {
    try {
        return decodeURIComponent(text)
    } catch {
        return text
    }
}

// rows are rebuilt on every read, so compare what they hold
function sameSources(a, b) {
    return a.length == b.length && a.every((s, i) =>
        s.predicate == b[i].predicate && s.value == b[i].value && s.literal == b[i].literal)
}

const scrollAreaStyles = theme => ({
    root: {
        maxHeight: 200,
    },
})