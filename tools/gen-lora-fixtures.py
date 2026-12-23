"""Generate reference LoRa IQ with gr-lora_sdr (independent of elrs.mjs).

Usage: python gen-lora-fixtures.py jobs.tsv outdir
Each jobs.tsv row: name sf cr preamble payload-hex
Writes <name>.cs8.gz: 2 MS/s signed 8-bit IQ, one implicit-header, CRC-less
frame at BW 500 kHz with sync word 0x12, as SX127x/LR1121 ELRS links use.
"""
import gzip
import sys
import time

import numpy as np
import pmt
from gnuradio import blocks, gr, lora_sdr

BW, FS = 500_000, 2_000_000


def frame(sf, cr, preamble, payload_hex):
    tb = gr.top_block()
    data = list(bytes.fromhex(payload_hex))
    src = blocks.vector_source_b(data, False, 1,
                                 [gr.tag_utils.python_to_tag((0, pmt.intern('packet_len'), pmt.from_long(len(data))))])
    chain = [
        src,
        lora_sdr.whitening(False, True, ',', 'packet_len'),
        lora_sdr.header(True, False, cr),
        lora_sdr.add_crc(False),
        lora_sdr.hamming_enc(cr, sf),
        lora_sdr.interleaver(cr, sf, 0, BW),
        lora_sdr.gray_demap(sf),
        lora_sdr.modulate(sf, FS, BW, [0x12], 4 * (1 << sf) * FS // BW, preamble),
    ]
    sink = blocks.vector_sink_c()
    tb.connect(*chain, sink)
    tb.start()
    time.sleep(1)
    tb.stop()
    tb.wait()
    return np.array(sink.data())


for row in open(sys.argv[1]):
    name, sf, cr, preamble, payload = row.split()
    x = frame(int(sf), int(cr), int(preamble), payload)
    iq = np.empty(2 * len(x), np.int8)
    iq[0::2], iq[1::2] = np.round(x.real * 100), np.round(x.imag * 100)
    with gzip.GzipFile(f'{sys.argv[2]}/{name}.cs8.gz', 'wb', mtime=0) as f:
        f.write(iq.tobytes())
    active = np.count_nonzero(np.abs(x) > .5)
    print(name, 'samples', len(x), 'active symbols', active / ((1 << int(sf)) * FS / BW))
