import { Box, ScrollArea, Text } from '@mantine/core'
import { useForceUpdate, useIntersection } from '@mantine/hooks'
import { useEffect, useState, useRef, useMemo, createElement } from 'react'
import { getHighlightColor } from '../modules/util'

export default function SequenceHighlighter({ sequence, annotations, onChange, isActive, wordSize, spacing = 12, scrollAreaProps = { h: 400 } }) {
    // force update when annotations are loaded -- forces refs to update
    const forceUpdate = useForceUpdate()    
    useEffect(() => {
        forceUpdate()
    }, [annotations, sequence, wordSize])
    
    // An unchecked annotation is not highlighted at all -- it contributes no
    // delimiters, so the sequence it covers renders as plain text. (It used to
    // be drawn in a lightened shade, which still colored the sequence.)
    const delimiters = annotations
        .filter(annotation => isActive(annotation.id))
        .reduce((delimiters, annotation) => {
            // Each annotation may have multiple ranges (wrap-around features on
            // circular plasmids). Emit a beg/end delimiter pair for each range
            // so both halves of the feature get highlighted, not just the
            // bounding envelope. Fall back to the singular `location` for
            // annotations produced by older code paths.
            const ranges = annotation.locations ?? [annotation.location];
            const pairs = ranges.flatMap(([start, end]) => [
                { loc: start, anno: annotation, beg: true },
                { loc: end, anno: annotation, beg: false },
            ]);
            return delimiters.concat(pairs);
        }, [])
        .sort((a,b) => a.loc < b.loc ? -1 : a.loc == b.loc ? 0 : 1);

    const sequenceSections = delimiters.reduce((seqSections, delimiter) => {
        let i = seqSections.length - 1;
        let lastSection = seqSections[i];

        const startingCharIndex = delimiter.loc - lastSection.start;

        let modifiedSection = [];
        if (startingCharIndex != 0) {
            modifiedSection.push({ 
                seq: lastSection.seq.slice(0, startingCharIndex), 
                annotations: lastSection.annotations, 
                start: lastSection.start,
            });
        }
        
        if (delimiter.beg) {
            modifiedSection.push({
                seq: lastSection.seq.slice(startingCharIndex),
                annotations: lastSection.annotations.concat(delimiter.anno),
                start: delimiter.loc
            });
        } else {            
            modifiedSection.push({
                seq: lastSection.seq.slice(startingCharIndex),
                annotations: lastSection.annotations.filter(anno => anno != delimiter.anno),
                start: delimiter.loc,
            });
        }

        return seqSections
            .slice(0, i)
            .concat(...modifiedSection);
    }, [{ seq: sequence, annotations: [], start: 0 }]);
    
    return (
        <>
            <div
                style={{overflowY: 'scroll', width: '100%', height: '500px', overflowX: 'clip'}}
            >
                {                                          
                    createElement(
                        'p', 
                        {
                            style: {fontFamily: "monospace", fontSize: "14px"}, 
                            // Only active annotations are rendered, so clicking a
                            // highlighted stretch always turns those annotations
                            // off. Re-enabling is done from the checkbox list.
                            onClick: e => {
                                if (e.target.tagName == 'SPAN') {
                                    const idx = parseInt(e.target.dataset.seqSectionIdx, 10);
                              
                                    sequenceSections[idx].annotations.forEach(anno => {
                                        onChange?.(anno.id, !isActive(anno.id));
                                    });                                    
                                }
                            }
                        },
                        ...insertSpaces(wordSize, sequenceSections.map((seqSection, i) => {
                            return seqSection.annotations.length == 0 ? seqSection.seq : createElement(
                                'span',
                                {
                                    style: {
                                        backgroundColor: colorFromAnnotations(seqSection.annotations),
                                        cursor: "pointer",
                                        borderStyle: "solid",
                                        borderRadius: "1px",
                                        borderWidth: "1px 0 1px 0",
                                        borderColor: darker(colorFromAnnotations(seqSection.annotations)),
                                    },
                                    'data-seq-section-idx': i,
                                    key: i,
                                },
                                seqSection.seq
                            );
                        }))
                    )                    
                }                
            </div>
            <OnScreenDetector onShow={() => forceUpdate()} />
        </>
    )
}

// Only active annotations ever reach here -- inactive ones are filtered out
// before delimiters are built, so there is no "inactive" shade to compute.
function colorFromAnnotations(annotations) {
    // return annotations[0].color;
    let rgbCollection = [];

    annotations.forEach(({ color }) => {
        // Create a dummy element to apply the color
        const dummyElement = document.createElement('div');
        dummyElement.style.color = getHighlightColor(color);

        document.body.appendChild(dummyElement);

        // Get the computed RGB values
        let computedColor = window.getComputedStyle(dummyElement).color;
        if (color == "grape") computedColor = "rgb(90, 75, 219)" 
        const rgbValues = computedColor.match(/\d+/g).map(Number);

        rgbCollection.push(rgbValues);

        // remove dummy element
        document.body.removeChild(dummyElement);
    });
        
    const rgbAvg = [0,1,2].map(i => {
        return parseInt(
            rgbCollection.reduce((avg, rgb) => {                
                return ((1.0 / rgbCollection.length) * rgb[i]) + avg;
            }, 0.0), 
            10
        );
    });

    // Guard against colors that are too dark for text highlighting
    const rgb = rgbNorm(rgbAvg);    
    
    // Convert RGB to RGB string format
    const rgbString = `rgb(${rgb.join(', ')})`

    return rgbString;
}


function rgbNorm(rgb) {
    const sum = rgb.reduce((sum, colorValue) => sum + colorValue);
    if (sum < 555) {
        const increment = (555 - sum) / 3;
        return rgb.map(c => c + increment);
    } else {
        return rgb;
    }
}

function darker(color) {
    // Create a dummy element to apply the color
    const dummyElement = document.createElement('div')
    dummyElement.style.color = color
    
    document.body.appendChild(dummyElement)

    // Get the computed RGB values
    const computedColor = window.getComputedStyle(dummyElement).color
    const rgbValues = computedColor.match(/\d+/g).map(Number)
  
    // remove dummy element
    document.body.removeChild(dummyElement)

    // Calculate darker RGB values
    const darkerRgbValues = rgbValues.map(value => Math.floor(value * 0.75))
  
    // Convert RGB to RGB string format
    const rgbString = `rgb(${darkerRgbValues.join(', ')})`

    return rgbString    
}

function insertSpaces(wordSize, sequenceParts) {
    let result = new Array(sequenceParts.length);
    let jump = wordSize;
    
    for (let i = 0; i < sequenceParts.length; i++) {
        let length;
        let text;

        if (sequenceParts[i].hasOwnProperty('length')) {
            length = sequenceParts[i].length;
            text = sequenceParts[i];
            result[i] = "";
            let prevJ = 0;
            let j;
            for (j = jump; j < length; j += wordSize) {
                result[i] += text.slice(prevJ, j) + ' ';
                prevJ = j;
            }
            result[i] += text.slice(prevJ, j) + (length == j ? ' ' : '');
            
            jump = wordSize - ((length + wordSize - jump) % wordSize);
         } else {            
            length = sequenceParts[i].props.children.length;
            text = sequenceParts[i].props.children;  
            let textWithSpaces = "";
            let prevJ = 0;
            let j;
            for (j = jump; j < length; j += wordSize) {
                textWithSpaces += text.slice(prevJ, j) + ' ';
                prevJ = j;
            }
            textWithSpaces += text.slice(prevJ, j) + (length == j ? ' ': '');
            result[i] = createElement('span', sequenceParts[i].props, textWithSpaces);
            jump = wordSize - ((length + wordSize - jump) % wordSize);
         }

    }

    return result;
}

function OnScreenDetector({ onShow }) {

    const bodyRef = useRef(document.querySelector("body"))
    const { ref, entry } = useIntersection({
        root: bodyRef.current,
        threshold: 1,
    })

    useEffect(() => {
        entry?.isIntersecting && onShow?.()
    }, [entry?.isIntersecting])

    return <Box ref={ref}></Box>
}
