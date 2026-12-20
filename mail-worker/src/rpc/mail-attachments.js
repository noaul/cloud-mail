import emailService from '../service/email-service';
import r2Service from '../service/r2-service';

const maxBytes = 1024 * 1024;
const unsafeName = /[\x00-\x1f\x7f/\\:;"<>|?*\u202a-\u202e\u2066-\u2069]/;

function safeName(name) {
	return typeof name === 'string' && name.length <= 255 && !unsafeName.test(name) && /[^.\s]/.test(name);
}

export function attachmentName(name) {
	return safeName(name) ? name : '附件';
}

function validate(condition) {
	if (!condition) throw new Error('附件无效');
}

export function outgoingAttachments(files = []) {
	validate(Array.isArray(files) && files.length <= 10);
	return [...files].map(({ name, base64 }) => {
		validate(safeName(name));
		validate(typeof base64 === 'string' && base64.length && base64.length <= Math.ceil(maxBytes / 3) * 4);
		const binary = atob(base64);
		validate(binary.length <= maxBytes && btoa(binary) === base64);
		return { filename: name, content: base64, type: 'application/octet-stream' };
	});
}

export async function download(c, file) {
	validate(Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= maxBytes);
	// 当前存储键为内容摘要加扩展名，只允许附件命名空间。
	validate(/^attachments\/[a-f0-9]{32}(?:\.[^/\\\x00-\x1f]*)?$/.test(file.key));
	const object = await r2Service.getObj(c, file.key);
	const reader = object.body.getReader();
	const bytes = new Uint8Array(file.size);
	let offset = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			validate(offset + value.byteLength <= bytes.length);
			bytes.set(value, offset);
			offset += value.byteLength;
		}
	} finally {
		await reader.cancel();
	}
	validate(offset === file.size);
	return { name: attachmentName(file.name), base64: await emailService.toAttachmentBase64({ content: bytes.buffer }) };
}
