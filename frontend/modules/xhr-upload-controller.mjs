/**
 * POST a request body with browser-native upload progress events.
 * Fetch does not currently expose broadly supported request-body progress,
 * while XMLHttpRequest.upload does.
 */
export function postWithUploadProgress(url, body, { signal, headers = {}, onProgress = null } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const error = new Error('The request was aborted.');
            error.name = 'AbortError';
            reject(error);
            return;
        }

        const xhr = new XMLHttpRequest();
        let settled = false;

        const cleanup = () => {
            signal?.removeEventListener('abort', abortRequest);
        };
        const settle = (callback, value) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback(value);
        };
        const abortRequest = () => {
            try {
                xhr.abort();
            } finally {
                // Some browsers do not emit an abort event if the signal wins
                // the race before send(); settle explicitly so callers cannot hang.
                const error = new Error('The request was aborted.');
                error.name = 'AbortError';
                settle(reject, error);
            }
        };

        // Register upload listeners before open() for compatibility with
        // browsers that only dispatch upload progress when listeners exist early.
        if (typeof onProgress === 'function' && xhr.upload?.addEventListener) {
            xhr.upload.addEventListener('progress', (event) => {
                if (!event.lengthComputable || event.total <= 0) return;
                try {
                    onProgress(event.loaded, event.total);
                } catch {
                    // A presentation callback must never interrupt the upload.
                }
            });
        }

        xhr.addEventListener('load', () => {
            settle(resolve, {
                ok: xhr.status >= 200 && xhr.status < 300,
                status: xhr.status,
                json: async () => JSON.parse(xhr.responseText || 'null')
            });
        });
        xhr.addEventListener('error', () => {
            settle(reject, new TypeError('Network request failed'));
        });
        xhr.addEventListener('abort', () => {
            const error = new Error('The request was aborted.');
            error.name = 'AbortError';
            settle(reject, error);
        });
        xhr.addEventListener('timeout', () => {
            const error = new Error('The request timed out.');
            error.name = 'TimeoutError';
            settle(reject, error);
        });

        try {
            xhr.open('POST', url, true);
            for (const [name, value] of Object.entries(headers)) {
                xhr.setRequestHeader(name, value);
            }
            signal?.addEventListener('abort', abortRequest, { once: true });
            if (signal?.aborted) {
                abortRequest();
                return;
            }
            xhr.send(body);
        } catch (error) {
            settle(reject, error);
        }
    });
}
