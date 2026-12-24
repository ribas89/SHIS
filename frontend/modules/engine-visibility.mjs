// Personal visibility preferences only; the server remains the provider authority.
export function normalizeHiddenEngines(value, engineIds) {
    const valid = new Set(engineIds);
    return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && valid.has(id)))] : [];
}

export function visibleEngineIds(engineIds, hiddenEngines) {
    const hidden = new Set(normalizeHiddenEngines(hiddenEngines, engineIds));
    return engineIds.filter(id => !hidden.has(id));
}

export function toggleEngineVisibility(engineIds, hiddenEngines, id) {
    const hidden = new Set(normalizeHiddenEngines(hiddenEngines, engineIds));
    if (engineIds.includes(id)) {
        if (hidden.has(id)) hidden.delete(id);
        else hidden.add(id);
    }
    return [...hidden];
}
