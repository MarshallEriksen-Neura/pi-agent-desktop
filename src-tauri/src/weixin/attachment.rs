use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyInit};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_ITEMS: usize = 4;
pub(super) const COMMAND: &str = "pi-weixin-attachment-v1";
pub(super) const RPC_PREFIX: &str = "weixin-attachment-";
pub(super) const ACK_PREFIX: &str = "weixin-attachment-ack:";
const CDN: &str = "https://novac2c.cdn.weixin.qq.com";
pub(super) const TRANSFER_CHUNK: usize = 192 * 1024;

pub(super) struct Attachment {
    pub name: String,
    pub mime: Option<String>,
    pub bytes: Vec<u8>,
}

pub(super) struct Media {
    url: reqwest::Url,
    key: Option<zeroize::Zeroizing<[u8; 16]>>,
    size: Option<usize>,
    name: String,
    image: bool,
}

fn key_hex(text: &[u8]) -> Option<[u8; 16]> {
    let mut result = [0; 16];
    let text = std::str::from_utf8(text).ok()?;
    if text.len() != 32 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    for (i, byte) in result.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(result)
}

fn media_url(reference: &Value) -> Option<reqwest::Url> {
    if let Some(raw) = reference["full_url"].as_str().filter(|s| !s.is_empty()) {
        if raw.len() <= 8192 {
            if let Ok(url) = reqwest::Url::parse(raw) {
                if url.scheme() == "https"
                    && url.host_str() == Some("novac2c.cdn.weixin.qq.com")
                    && url.port_or_known_default() == Some(443)
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none()
                {
                    return Some(url);
                }
            }
        }
    }
    let query = reference["encrypt_query_param"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 8192)?;
    let mut url = reqwest::Url::parse(&format!("{CDN}/c2c/download")).ok()?;
    url.query_pairs_mut()
        .append_pair("encrypted_query_param", query);
    Some(url)
}

pub(super) fn filename(raw: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let value = last
        .chars()
        .filter(|c| !c.is_control() && *c != '\u{2028}' && *c != '\u{2029}')
        .take(96)
        .collect::<String>();
    let value = value.trim().trim_start_matches('.');
    if value.is_empty() {
        "attachment".to_owned()
    } else {
        value.to_owned()
    }
}

impl Media {
    pub fn parse(item: &Value) -> Option<Self> {
        let image = item["type"] == 2;
        let media = if image {
            &item["image_item"]
        } else {
            &item["file_item"]
        };
        let reference = &media["media"];
        let key = if let Some(key) = media["aeskey"].as_str().filter(|_| image) {
            Some(key_hex(key.as_bytes())?)
        } else if let Some(encoded) = reference["aes_key"].as_str() {
            if encoded.len() > 64 {
                return None;
            }
            let decoded = zeroize::Zeroizing::new(STANDARD.decode(encoded).ok()?);
            Some(
                decoded
                    .as_slice()
                    .try_into()
                    .ok()
                    .or_else(|| key_hex(&decoded))?,
            )
        } else if image {
            None
        } else {
            return None;
        };
        let size = if image {
            None
        } else {
            media["len"].as_str().and_then(|s| s.parse::<usize>().ok())
        };
        Some(Self {
            url: media_url(reference)?,
            key: key.map(zeroize::Zeroizing::new),
            size,
            name: filename(media["file_name"].as_str().unwrap_or("attachment")),
            image,
        })
    }
}

fn image_format(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", "png"))
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some(("image/jpeg", "jpg"))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("image/gif", "gif"))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(("image/webp", "webp"))
    } else {
        None
    }
}

fn decrypt_media(bytes: &mut Vec<u8>, key: &[u8]) -> Result<(), &'static str> {
    let length = ecb::Decryptor::<aes::Aes128>::new_from_slice(key)
        .map_err(|_| "attachmentFailed")?
        .decrypt_padded_mut::<Pkcs7>(bytes)
        .map_err(|_| "attachmentFailed")?
        .len();
    bytes.truncate(length);
    Ok(())
}

pub(super) async fn download(items: Vec<Media>) -> Result<Vec<Attachment>, &'static str> {
    if items.len() > MAX_ITEMS {
        return Err("attachmentTooLarge");
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|_| "attachmentFailed")?;
    let fetch = async {
        let mut attachments = Vec::with_capacity(items.len());
        let mut remaining = MAX_BYTES;
        for item in items {
            if item.size.is_some_and(|size| size > remaining) {
                return Err("attachmentTooLarge");
            }
            let limit = remaining + if item.key.is_some() { 16 } else { 0 };
            let mut response = client
                .get(item.url)
                .send()
                .await
                .map_err(|_| "attachmentFailed")?;
            if !response.status().is_success() {
                return Err("attachmentFailed");
            }
            if response
                .content_length()
                .is_some_and(|size| size > limit as u64)
            {
                return Err("attachmentTooLarge");
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| "attachmentFailed")? {
                if chunk.len() > limit - bytes.len() {
                    return Err("attachmentTooLarge");
                }
                bytes.extend_from_slice(&chunk);
            }
            if let Some(key) = item.key {
                decrypt_media(&mut bytes, key.as_ref())?;
            }
            if bytes.len() > remaining {
                return Err("attachmentTooLarge");
            }
            if item.size.is_some_and(|size| size != bytes.len()) {
                return Err("attachmentFailed");
            }
            remaining -= bytes.len();
            let format = image_format(&bytes);
            if item.image && format.is_none() {
                return Err("attachmentFailed");
            }
            let name = if item.image {
                format!("image-{}.{}", attachments.len() + 1, format.unwrap().1)
            } else {
                item.name
            };
            attachments.push(Attachment {
                name,
                mime: format.map(|f| f.0.to_owned()),
                bytes,
            });
        }
        Ok(attachments)
    };
    tokio::time::timeout(Duration::from_secs(35), fetch)
        .await
        .map_err(|_| "attachmentFailed")?
}

#[derive(Serialize)]
struct WireAttachment<'a> {
    name: &'a str,
    mime: Option<&'a str>,
    data: String,
}

pub(super) fn encode(files: &[Attachment]) -> Result<String, String> {
    let files = files
        .iter()
        .map(|file| WireAttachment {
            name: &file.name,
            mime: file.mime.as_deref(),
            data: STANDARD.encode(&file.bytes),
        })
        .collect::<Vec<_>>();
    serde_json::to_string(&files).map_err(|_| "attachmentFailed".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_decryption_matches_the_wechat_cdn_padding_format() {
        use aes::cipher::BlockEncryptMut;
        let key = b"0123456789abcdef";
        let original = b"sample \x00attachment";
        let mut bytes = [0; 32];
        bytes[..original.len()].copy_from_slice(original);
        let mut encrypted = ecb::Encryptor::<aes::Aes128>::new_from_slice(key)
            .unwrap()
            .encrypt_padded_mut::<Pkcs7>(&mut bytes, original.len())
            .unwrap()
            .to_vec();
        assert!(decrypt_media(&mut encrypted.clone().split_off(1), key).is_err());
        decrypt_media(&mut encrypted, key).unwrap();
        assert_eq!(encrypted, original);
    }

    #[test]
    fn attachment_metadata_only_uses_wechat_cdn_and_sanitizes_file_names() {
        let media = Media::parse(&serde_json::json!({"type":4,"file_item":{
            "file_name":"../../work\\\\报告.pdf","len":"9","media":{
                "full_url":"https://example.org/private","encrypt_query_param":"a+b&x",
                "aes_key":STANDARD.encode(b"0123456789abcdef")
            }
        }}))
        .unwrap();
        assert_eq!(media.name, "报告.pdf");
        assert_eq!(media.url.host_str(), Some("novac2c.cdn.weixin.qq.com"));
        assert_eq!(media.url.query_pairs().next().unwrap().1, "a+b&x");
        assert!(
            Media::parse(&serde_json::json!({"type":4,"file_item":{"media":{
                "full_url":"https://novac2c.cdn.weixin.qq.com.example.org/file",
                "aes_key":STANDARD.encode(b"0123456789abcdef")
            }}}))
            .is_none()
        );
        assert_eq!(image_format(b"RIFFxxxxWEBP").unwrap().0, "image/webp");
    }
}

pub(super) fn copy(replies: &super::Replies, key: &str) -> String {
    if let Some(text) = replies.attachment.as_ref().and_then(|copy| copy.get(key)) {
        return text.clone();
    }
    let zh = matches!(replies.local.as_str(), "本地" | "服务器");
    let (zh_text, en_text) = match key {
        "attachmentReceiving" => ("正在接收微信附件…", "Receiving WeChat attachments…"),
        "attachmentPrompt" => ("请查看并简要说明这些微信附件。", "Review these WeChat attachments and briefly describe them."),
        "attachmentTooLarge" => ("一次最多发送 4 个附件，合计不超过 8 MB。请压缩或分开发送。", "Send up to 4 attachments and 8 MB total per message."),
        "attachmentFailed" => ("无法下载或读取微信附件，请重新发送。", "Could not download or read the WeChat attachments. Please send them again."),
        "attachmentUnavailable" => ("当前执行端无法处理微信附件。请更新桌面端、微信服务和目标机的 SSH 启动器后重试。", "This execution target could not handle WeChat attachments. Update Pi Desktop, the WeChat service, and the target’s SSH launcher before retrying."),
        "attachmentCapacity" => ("待处理附件已占满空间。请先完成或取消队列中的任务。", "Pending attachments are using all available storage. Finish or discard queued tasks first."),
        "attachmentQuestion" => ("当前任务正在等待回答。请先回答或取消问题，再发送附件。", "The current task is waiting for an answer. Answer or cancel it before sending attachments."),
        _ => return replies.failed.clone(),
    };
    if zh { zh_text } else { en_text }.to_owned()
}
