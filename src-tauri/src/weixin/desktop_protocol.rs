//! Private transport between a user's Weixin gateway and an opted-in desktop.
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::io::{self, BufRead, Read, Write};

pub(super) const LINE_LIMIT: usize = 1024 * 1024;
pub(super) const HELLO_LIMIT: usize = 4096;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Registration {
    pub device_id: String,
    pub generation: String,
    pub key: String,
}

impl Registration {
    pub fn valid(&self) -> bool {
        hex(&self.device_id, 32) && hex(&self.generation, 32) && hex(&self.key, 32)
    }

    pub fn socket_name(&self) -> String {
        format!("{}.sock", self.generation)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Hello {
    pub key: String,
    pub workspace_id: String,
    pub probe: bool,
    pub resume: Option<String>,
}

pub(super) fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(super) fn same_key(expected: &str, value: &str) -> bool {
    hex(value, 32)
        && expected.len() == value.len()
        && expected
            .bytes()
            .zip(value.bytes())
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

pub(super) fn line(reader: &mut impl BufRead, limit: usize) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    let count = reader.take(limit as u64 + 1).read_until(b'\n', &mut line)?;
    if count == 0 {
        return Ok(None);
    }
    if count > limit || line.last() != Some(&b'\n') {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(line))
}

pub(super) fn read<T: DeserializeOwned>(reader: &mut impl BufRead, limit: usize) -> io::Result<T> {
    let data = line(reader, limit)?.ok_or(io::ErrorKind::UnexpectedEof)?;
    serde_json::from_slice(&data).map_err(Into::into)
}

pub(super) fn write(writer: &mut impl Write, payload: &impl Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, payload)?;
    writer.write_all(b"\n")?;
    writer.flush()
}
