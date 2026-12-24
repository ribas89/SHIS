const SAMPLE_IMAGE_URL = 'https://example.com/image.jpg';
const STATES = new Set(['active', 'degraded', 'deprecated']);
const DISPATCH_METHODS = new Set(['url-template', 'manual-only']);

export function createEngineRegistry(records) {
    const registry = Object.create(null);
    for (const record of records) {
        if (record.enabled === false) continue;
        const manualOnly = record.dispatchMethod === 'manual-only';
        registry[record.id] = Object.freeze({
            ...record,
            manualOnly,
            url: (sourceUrl) => manualOnly ? record.manualUrl : record.urlTemplate.replace('{url}', encodeURIComponent(sourceUrl))
        });
    }
    return Object.freeze(registry);
}

export function validateEngineRegistry(registry) {
    const errors = [];
    for (const [id, engine] of Object.entries(registry || {})) {
        if (!/^[a-z][a-z0-9_]{1,40}$/.test(id)) errors.push(`${id}: invalid id`);
        if (!engine?.name || !engine.host) errors.push(`${id}: missing identity`);
        if (!Array.isArray(engine?.capabilities) || engine.capabilities.length === 0) errors.push(`${id}: missing capabilities`);
        if (!STATES.has(engine?.state)) errors.push(`${id}: invalid state`);
        if (!DISPATCH_METHODS.has(engine?.dispatchMethod)) errors.push(`${id}: invalid dispatch method`);
        if (!['remote-url', 'biometric-manual', 'custom-remote-url'].includes(engine?.privacyClass)) errors.push(`${id}: invalid privacy class`);
        if (engine?.lastVerified && !/^\d{4}-\d{2}-\d{2}$/.test(engine.lastVerified)) errors.push(`${id}: invalid verification date`);
        try {
            const manual = new URL(engine.manualUrl);
            const target = new URL(engine.url(SAMPLE_IMAGE_URL));
            if (manual.protocol !== 'https:' || target.protocol !== 'https:') errors.push(`${id}: non-HTTPS target`);
        } catch {
            errors.push(`${id}: invalid URL constructor`);
        }
    }
    return Object.freeze({ valid: errors.length === 0, errors });
}

export async function verifyEngineRegistry(registry, { network = false, fetchFunction = globalThis.fetch } = {}) {
    const contract = validateEngineRegistry(registry);
    const engines = [];
    for (const [id, engine] of Object.entries(registry)) {
        const record = { id, state: engine.state, lastVerified: engine.lastVerified, contract: contract.errors.filter((error) => error.startsWith(`${id}:`)) };
        if (network) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort('timeout'), 5_000);
            try {
                const response = await fetchFunction(engine.manualUrl, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
                record.reachability = { reachable: response.status > 0 && response.status < 500, status: response.status };
            } catch (error) {
                record.reachability = { reachable: false, error: String(error?.name || 'network-error') };
            } finally {
                clearTimeout(timeout);
            }
        }
        engines.push(record);
    }
    return Object.freeze({ generatedAt: new Date().toISOString(), deterministicValid: contract.valid, engines });
}

export function engineControlMetadata(engine) {
    return {
        title: `${engine.host} • ${engine.capabilities.join(', ')} • ${engine.state} • verified ${engine.lastVerified}`,
        summary: engine.state === 'active' ? engine.input.replaceAll('-', ' ') : engine.state,
        enabled: engine.state === 'active'
    };
}
