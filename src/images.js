import {ProviderError} from './provider.js';

const DEFAULT_IMAGE_CONCURRENCY = 4;

export async function prepareImagePrompt(options, services, {eagerFromIndex = 0, concurrency = DEFAULT_IMAGE_CONCURRENCY} = {}) {
  const projectedMessages = [], transportMessages = [], descriptors = [];
  const attachments = new Map();
  const inflight = new Map();
  for (let messageIndex = 0; messageIndex < options.messages.length; messageIndex++) {
    const original = options.messages[messageIndex];
    const projectedContent = [];
    const attachSdkData = original.role === 'tool' || original.role === 'user';
    const transportContent = attachSdkData ? [] : null;
    for (const part of original.content) {
      if (options.signal?.aborted) throw new ProviderError('ABORTED','Request cancelled');
      if (part.type !== 'image') {
        projectedContent.push(part);
        if (transportContent) transportContent.push(part);
      } else if (part.offloaded) {
        const textPart = {type:'text',text:services.offloadedImageText(part.attachment)};
        projectedContent.push(textPart);
        if (transportContent) transportContent.push(textPart);
      } else {
        if (!services.attachments) throw new ProviderError('IMAGE_STORE_UNAVAILABLE','Image storage is unavailable');
        const sdkImage = descriptors.length + 1;
        const projectedPart = {...part,sdkImage};
        projectedContent.push(projectedPart);
        let transportPart;
        if (transportContent) {
          transportPart = {...projectedPart};
          transportContent.push(transportPart);
        }
        descriptors.push({
          index: sdkImage - 1,
          messageIndex,
          reference: part.attachment,
          transportPart,
        });
      }
    }
    const projectedMessage = {...original,content:projectedContent};
    projectedMessages.push(projectedMessage);
    transportMessages.push(transportContent ? {...original,content:transportContent} : projectedMessage);
  }

  const images = new Array(descriptors.length);
  const maxWorkers = Math.max(1, Number.isSafeInteger(concurrency) ? concurrency : DEFAULT_IMAGE_CONCURRENCY);

  const loadBase64 = (reference, signal) => {
    const id = reference.attachmentId;
    if (attachments.has(id)) return Promise.resolve(attachments.get(id));
    if (inflight.has(id)) return inflight.get(id);
    const work = (async () => {
      if (signal?.aborted) throw new ProviderError('ABORTED','Request cancelled');
      let file;
      try {file = await services.attachments.readImage(reference, signal);}
      catch {
        throw new ProviderError(signal?.aborted ? 'ABORTED' : 'IMAGE_READ_FAILED','Image attachment could not be read');
      }
      if (signal?.aborted) throw new ProviderError('ABORTED','Request cancelled');
      const base64 = Buffer.from(file.data).toString('base64');
      attachments.set(id, base64);
      return base64;
    })().finally(() => {inflight.delete(id);});
    inflight.set(id, work);
    return work;
  };

  async function resolveRange(fromIndex = 0, signal = options.signal) {
    const pending = descriptors.filter(d => d.messageIndex >= fromIndex && images[d.index] === undefined);
    if (!pending.length) return images;
    const uniqueRefs = [];
    const seen = new Set();
    for (const d of pending) {
      const id = d.reference.attachmentId;
      if (attachments.has(id) || seen.has(id)) continue;
      seen.add(id);
      uniqueRefs.push(d.reference);
    }
    if (uniqueRefs.length) {
      let cursor = 0;
      let failure;
      const worker = async () => {
        while (cursor < uniqueRefs.length && !failure) {
          if (signal?.aborted) {failure = new ProviderError('ABORTED','Request cancelled'); return;}
          const ref = uniqueRefs[cursor++];
          try {await loadBase64(ref, signal);}
          catch (err) {failure ??= err;}
        }
      };
      await Promise.all(Array.from({length: Math.min(maxWorkers, uniqueRefs.length)}, worker));
      if (failure) throw failure;
    }
    if (signal?.aborted) throw new ProviderError('ABORTED','Request cancelled');
    for (const d of pending) {
      const base64 = attachments.get(d.reference.attachmentId);
      const entry = {
        data: base64,
        mimeType: d.reference.mediaType,
        dimension: {width: d.reference.width, height: d.reference.height},
      };
      images[d.index] = entry;
      if (d.transportPart) d.transportPart.sdkData = entry;
    }
    return images;
  }

  await resolveRange(eagerFromIndex, options.signal);
  return {
    images,
    messages: projectedMessages,
    transportMessages,
    resolveRange,
    resolveAll: (signal = options.signal) => resolveRange(0, signal),
  };
}

export async function imagePrompt(options, services) {
  const prepared = await prepareImagePrompt(options, services, {eagerFromIndex: 0});
  return {images: prepared.images, messages: prepared.messages};
}
