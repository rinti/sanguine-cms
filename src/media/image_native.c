#include <limits.h>
#include <math.h>
#include <setjmp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <jpeglib.h>
#include <png.h>
#include <webp/decode.h>
#include <webp/demux.h>
#include <webp/encode.h>

enum {
    IMG_OK = 0,
    IMG_ERR_INVALID = -1,
    IMG_ERR_CORRUPT = -2,
    IMG_ERR_LIMIT = -3,
    IMG_ERR_NOMEM = -4,
};

enum {
    FIT_CONTAIN = 0,
    FIT_COVER = 1,
    FIT_CROP = 2,
};

enum {
    FMT_WEBP = 0,
    FMT_JPEG = 1,
    FMT_PNG = 2,
};

typedef struct {
    uint32_t width;
    uint32_t height;
    uint32_t orient;
} SanguineProbeOut;

typedef struct {
    uintptr_t handle;
    uint64_t len;
    uint32_t width;
    uint32_t height;
} SanguineTransformOut;

typedef struct {
    uint32_t max_source_w;
    uint32_t max_source_h;
    uint64_t max_source_pixels;
    uint32_t max_output_w;
    uint32_t max_output_h;
    uint32_t target_w;
    uint32_t target_h;
    uint32_t fit_mode;
    uint32_t out_format;
    uint32_t quality;
    double focal_x;
    double focal_y;
} SanguineTransformParams;

typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
    int failed;
} GrowBuf;

static uint16_t read_u16_le(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint16_t read_u16_be(const uint8_t *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | (uint16_t)p[1]);
}

static uint32_t read_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint32_t read_u32_be(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

// Parse EXIF orientation tag (0x0112) from a raw TIFF block or "Exif\0\0" + TIFF block.
static uint32_t parse_exif_orientation(const uint8_t *buf, size_t len) {
    if (!buf || len < 8) return 1;
    if (len >= 14 && memcmp(buf, "Exif\0\0", 6) == 0) {
        buf += 6;
        len -= 6;
    }
    if (len < 8) return 1;
    int le = 0;
    if (buf[0] == 'I' && buf[1] == 'I') {
        le = 1;
    } else if (buf[0] == 'M' && buf[1] == 'M') {
        le = 0;
    } else {
        return 1;
    }
    uint16_t magic = le ? read_u16_le(buf + 2) : read_u16_be(buf + 2);
    if (magic != 42) return 1;
    uint32_t ifd_off = le ? read_u32_le(buf + 4) : read_u32_be(buf + 4);
    if (ifd_off < 8 || (size_t)ifd_off + 2 > len) return 1;
    uint16_t count = le ? read_u16_le(buf + ifd_off) : read_u16_be(buf + ifd_off);
    if (count > 256) count = 256;
    size_t pos = (size_t)ifd_off + 2;
    for (uint16_t i = 0; i < count; i++) {
        if (pos + 12 > len) break;
        uint16_t tag = le ? read_u16_le(buf + pos) : read_u16_be(buf + pos);
        uint16_t type = le ? read_u16_le(buf + pos + 2) : read_u16_be(buf + pos + 2);
        uint32_t num = le ? read_u32_le(buf + pos + 4) : read_u32_be(buf + pos + 4);
        if (tag == 0x0112 && type == 3 && num == 1) {
            uint16_t val = le ? read_u16_le(buf + pos + 8) : read_u16_be(buf + pos + 8);
            if (val >= 1 && val <= 8) return (uint32_t)val;
            return 1;
        }
        pos += 12;
    }
    return 1;
}

static int check_source_limits(uint32_t w, uint32_t h, uint32_t max_w, uint32_t max_h, uint64_t max_pixels) {
    if (w == 0 || h == 0) return IMG_ERR_CORRUPT;
    if (w > max_w || h > max_h) return IMG_ERR_LIMIT;
    uint64_t pixels = (uint64_t)w * (uint64_t)h;
    if (pixels == 0 || pixels > max_pixels) return IMG_ERR_LIMIT;
    if (pixels > (uint64_t)(SIZE_MAX / 4)) return IMG_ERR_LIMIT;
    return IMG_OK;
}

// --- PNG via libpng ---

typedef struct {
    const uint8_t *data;
    size_t len;
    size_t pos;
} PngMemReader;

static void png_mem_read_cb(png_structp png_ptr, png_bytep out, png_size_t count) {
    PngMemReader *r = (PngMemReader *)png_get_io_ptr(png_ptr);
    if (!r || count > r->len - r->pos) {
        png_error(png_ptr, "unexpected EOF");
        return;
    }
    memcpy(out, r->data + r->pos, count);
    r->pos += count;
}

static void png_silent_warning_cb(png_structp png_ptr, png_const_charp msg) {
    (void)png_ptr;
    (void)msg;
}

static uint32_t scan_png_exif_orientation(const uint8_t *data, size_t len) {
    if (!data || len < 16) return 1;
    size_t pos = 8;
    for (uint32_t steps = 0; steps < 512 && pos + 12 <= len; steps++) {
        uint32_t clen = read_u32_be(data + pos);
        const uint8_t *ctype = data + pos + 4;
        pos += 8;
        if ((size_t)clen > len - pos || (size_t)clen + 4 > len - pos) break;
        if (memcmp(ctype, "eXIf", 4) == 0 && clen >= 8) {
            return parse_exif_orientation(data + pos, (size_t)clen);
        }
        if (memcmp(ctype, "IEND", 4) == 0) break;
        pos += (size_t)clen + 4;
    }
    return 1;
}

static int decode_or_probe_png(
    const uint8_t *data, size_t len,
    uint32_t max_w, uint32_t max_h, uint64_t max_pixels,
    int decode_pixels,
    uint32_t *out_w, uint32_t *out_h, uint32_t *out_orient,
    uint8_t **out_rgba
) {
    png_structp png_ptr = png_create_read_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, png_silent_warning_cb);
    if (!png_ptr) return IMG_ERR_NOMEM;
    png_infop info_ptr = png_create_info_struct(png_ptr);
    if (!info_ptr) {
        png_destroy_read_struct(&png_ptr, NULL, NULL);
        return IMG_ERR_NOMEM;
    }

    uint8_t *volatile rgba = NULL;
    png_bytep *volatile rows = NULL;
    volatile int err_code = IMG_ERR_CORRUPT;

    if (setjmp(png_jmpbuf(png_ptr))) {
        free(rows);
        free(rgba);
        png_destroy_read_struct(&png_ptr, &info_ptr, NULL);
        return err_code;
    }

    // Set libpng hard dimension and chunk allocation limits before reading info.
    png_set_user_limits(png_ptr, max_w, max_h);
    png_set_chunk_cache_max(png_ptr, 32);
    png_set_chunk_malloc_max(png_ptr, 1024 * 1024);
    png_set_keep_unknown_chunks(png_ptr, PNG_HANDLE_CHUNK_NEVER, NULL, 0);

    PngMemReader reader = { data, len, 0 };
    png_set_read_fn(png_ptr, &reader, png_mem_read_cb);

    // Peek IHDR width/height directly first so dimensions > max_w/max_h return IMG_ERR_LIMIT cleanly
    // instead of libpng's generic longjmp error.
    if (len >= 29 && memcmp(data + 12, "IHDR", 4) == 0) {
        uint32_t ihdr_w = read_u32_be(data + 16);
        uint32_t ihdr_h = read_u32_be(data + 20);
        int lim = check_source_limits(ihdr_w, ihdr_h, max_w, max_h, max_pixels);
        if (lim != IMG_OK) {
            png_destroy_read_struct(&png_ptr, &info_ptr, NULL);
            return lim;
        }
    }

    png_read_info(png_ptr, info_ptr);

    png_uint_32 w = png_get_image_width(png_ptr, info_ptr);
    png_uint_32 h = png_get_image_height(png_ptr, info_ptr);
    int lim = check_source_limits(w, h, max_w, max_h, max_pixels);
    if (lim != IMG_OK) {
        png_destroy_read_struct(&png_ptr, &info_ptr, NULL);
        return lim;
    }

    uint32_t orient = 1;
#ifdef PNG_eXIf_SUPPORTED
    png_uint_32 exif_len = 0;
    png_bytep exif_buf = NULL;
    if (png_get_eXIf_1(png_ptr, info_ptr, &exif_len, &exif_buf) == PNG_INFO_eXIf && exif_buf && exif_len > 0) {
        orient = parse_exif_orientation(exif_buf, (size_t)exif_len);
    }
#endif
    if (orient == 1) {
        orient = scan_png_exif_orientation(data, len);
    }

    if (!decode_pixels) {
        *out_w = (uint32_t)w;
        *out_h = (uint32_t)h;
        *out_orient = orient;
        png_destroy_read_struct(&png_ptr, &info_ptr, NULL);
        return IMG_OK;
    }

    int bit_depth = png_get_bit_depth(png_ptr, info_ptr);
    int color_type = png_get_color_type(png_ptr, info_ptr);
    if (bit_depth == 16) png_set_strip_16(png_ptr);
    if (color_type == PNG_COLOR_TYPE_PALETTE) png_set_palette_to_rgb(png_ptr);
    if (color_type == PNG_COLOR_TYPE_GRAY && bit_depth < 8) png_set_expand_gray_1_2_4_to_8(png_ptr);
    if (png_get_valid(png_ptr, info_ptr, PNG_INFO_tRNS)) png_set_tRNS_to_alpha(png_ptr);
    if (color_type == PNG_COLOR_TYPE_RGB || color_type == PNG_COLOR_TYPE_GRAY || color_type == PNG_COLOR_TYPE_PALETTE) {
        png_set_filler(png_ptr, 0xFF, PNG_FILLER_AFTER);
    }
    if (color_type == PNG_COLOR_TYPE_GRAY || color_type == PNG_COLOR_TYPE_GRAY_ALPHA) {
        png_set_gray_to_rgb(png_ptr);
    }
    png_set_interlace_handling(png_ptr);
    png_read_update_info(png_ptr, info_ptr);

    size_t row_bytes = (size_t)w * 4;
    if (png_get_rowbytes(png_ptr, info_ptr) != row_bytes) {
        png_destroy_read_struct(&png_ptr, &info_ptr, NULL);
        return IMG_ERR_CORRUPT;
    }

    size_t total_bytes = (size_t)h * row_bytes;
    rgba = (uint8_t *)malloc(total_bytes);
    rows = (png_bytep *)malloc((size_t)h * sizeof(png_bytep));
    if (!rgba || !rows) {
        free(rows);
        free(rgba);
        png_destroy_read_struct(&png_ptr, &info_ptr, NULL);
        return IMG_ERR_NOMEM;
    }
    for (png_uint_32 y = 0; y < h; y++) {
        rows[y] = rgba + (size_t)y * row_bytes;
    }

    png_read_image(png_ptr, rows);
    png_read_end(png_ptr, info_ptr);

#ifdef PNG_eXIf_SUPPORTED
    if (orient == 1) {
        exif_len = 0;
        exif_buf = NULL;
        if (png_get_eXIf_1(png_ptr, info_ptr, &exif_len, &exif_buf) == PNG_INFO_eXIf && exif_buf && exif_len > 0) {
            orient = parse_exif_orientation(exif_buf, (size_t)exif_len);
        }
    }
#endif

    free(rows);
    png_destroy_read_struct(&png_ptr, &info_ptr, NULL);
    *out_w = (uint32_t)w;
    *out_h = (uint32_t)h;
    *out_orient = orient;
    *out_rgba = rgba;
    return IMG_OK;
}

// --- JPEG via libjpeg ---

typedef struct {
    struct jpeg_error_mgr pub;
    jmp_buf env;
    int err_code;
} JpegErrMgr;

typedef struct {
    struct jpeg_progress_mgr pub;
    uint32_t max_scans;
} JpegProgressMgr;

enum {
    JPEG_MAX_PROGRESSIVE_SCANS = 64,
    JPEG_MAX_MEMORY_BYTES = 128 * 1024 * 1024,
};

static void jpeg_err_exit_cb(j_common_ptr cinfo) {
    JpegErrMgr *mgr = (JpegErrMgr *)cinfo->err;
    if (mgr->err_code == IMG_OK) mgr->err_code = IMG_ERR_CORRUPT;
    longjmp(mgr->env, 1);
}

static void jpeg_progress_cb(j_common_ptr cinfo) {
    if (!cinfo->is_decompressor) return;
    JpegProgressMgr *pm = (JpegProgressMgr *)cinfo->progress;
    j_decompress_ptr dinfo = (j_decompress_ptr)cinfo;
    if (dinfo->input_scan_number > (int)pm->max_scans) {
        JpegErrMgr *mgr = (JpegErrMgr *)cinfo->err;
        mgr->err_code = IMG_ERR_LIMIT;
        longjmp(mgr->env, 1);
    }
}

static void jpeg_silent_output_cb(j_common_ptr cinfo) {
    (void)cinfo;
}

static int decode_or_probe_jpeg(
    const uint8_t *data, size_t len,
    uint32_t max_w, uint32_t max_h, uint64_t max_pixels,
    int decode_pixels,
    uint32_t *out_w, uint32_t *out_h, uint32_t *out_orient,
    uint8_t **out_rgba
) {
    struct jpeg_decompress_struct cinfo;
    JpegErrMgr jerr;
    JpegProgressMgr jprog;
    uint8_t *volatile rgba = NULL;
    uint8_t *volatile row_rgb = NULL;

    cinfo.err = jpeg_std_error(&jerr.pub);
    jerr.pub.error_exit = jpeg_err_exit_cb;
    jerr.pub.output_message = jpeg_silent_output_cb;
    jerr.err_code = IMG_OK;

    if (setjmp(jerr.env)) {
        free(row_rgb);
        free(rgba);
        jpeg_destroy_decompress(&cinfo);
        return jerr.err_code != IMG_OK ? jerr.err_code : IMG_ERR_CORRUPT;
    }

    jpeg_create_decompress(&cinfo);
    if (cinfo.mem) {
        cinfo.mem->max_memory_to_use = JPEG_MAX_MEMORY_BYTES;
    }
    memset(&jprog, 0, sizeof(jprog));
    jprog.pub.progress_monitor = jpeg_progress_cb;
    jprog.max_scans = JPEG_MAX_PROGRESSIVE_SCANS;
    cinfo.progress = &jprog.pub;
    jpeg_mem_src(&cinfo, data, (unsigned long)len);
    jpeg_save_markers(&cinfo, JPEG_APP0 + 1, 65535);

    if (jpeg_read_header(&cinfo, TRUE) != JPEG_HEADER_OK) {
        jpeg_destroy_decompress(&cinfo);
        return IMG_ERR_CORRUPT;
    }

    uint32_t w = (uint32_t)cinfo.image_width;
    uint32_t h = (uint32_t)cinfo.image_height;
    int lim = check_source_limits(w, h, max_w, max_h, max_pixels);
    if (lim != IMG_OK) {
        jpeg_destroy_decompress(&cinfo);
        return lim;
    }

    uint32_t orient = 1;
    for (jpeg_saved_marker_ptr m = cinfo.marker_list; m != NULL; m = m->next) {
        if (m->marker == JPEG_APP0 + 1 && m->data_length >= 14 && memcmp(m->data, "Exif\0\0", 6) == 0) {
            orient = parse_exif_orientation(m->data, (size_t)m->data_length);
            break;
        }
    }

    if (!decode_pixels) {
        *out_w = w;
        *out_h = h;
        *out_orient = orient;
        jpeg_destroy_decompress(&cinfo);
        return IMG_OK;
    }

    cinfo.out_color_space = JCS_RGB;
    jpeg_start_decompress(&cinfo);
    w = (uint32_t)cinfo.output_width;
    h = (uint32_t)cinfo.output_height;
    lim = check_source_limits(w, h, max_w, max_h, max_pixels);
    if (lim != IMG_OK || cinfo.output_components != 3) {
        jpeg_destroy_decompress(&cinfo);
        return lim != IMG_OK ? lim : IMG_ERR_CORRUPT;
    }

    rgba = (uint8_t *)malloc((size_t)w * (size_t)h * 4);
    row_rgb = (uint8_t *)malloc((size_t)w * 3);
    if (!rgba || !row_rgb) {
        free(row_rgb);
        free(rgba);
        jpeg_destroy_decompress(&cinfo);
        return IMG_ERR_NOMEM;
    }

    while (cinfo.output_scanline < h) {
        uint32_t y = (uint32_t)cinfo.output_scanline;
        JSAMPROW ptr = row_rgb;
        if (jpeg_read_scanlines(&cinfo, &ptr, 1) != 1) {
            free(row_rgb);
            free(rgba);
            jpeg_destroy_decompress(&cinfo);
            return IMG_ERR_CORRUPT;
        }
        uint8_t *dst = rgba + (size_t)y * (size_t)w * 4;
        for (uint32_t x = 0; x < w; x++) {
            dst[x * 4 + 0] = row_rgb[x * 3 + 0];
            dst[x * 4 + 1] = row_rgb[x * 3 + 1];
            dst[x * 4 + 2] = row_rgb[x * 3 + 2];
            dst[x * 4 + 3] = 255;
        }
    }

    jpeg_finish_decompress(&cinfo);
    jpeg_destroy_decompress(&cinfo);
    free(row_rgb);

    *out_w = w;
    *out_h = h;
    *out_orient = orient;
    *out_rgba = rgba;
    return IMG_OK;
}

// --- WebP via libwebp + libwebpdemux ---

static int decode_or_probe_webp(
    const uint8_t *data, size_t len,
    uint32_t max_w, uint32_t max_h, uint64_t max_pixels,
    int decode_pixels,
    uint32_t *out_w, uint32_t *out_h, uint32_t *out_orient,
    uint8_t **out_rgba
) {
    WebPBitstreamFeatures features;
    if (WebPGetFeatures(data, len, &features) != VP8_STATUS_OK) {
        return IMG_ERR_CORRUPT;
    }
    if (features.width <= 0 || features.height <= 0) {
        return IMG_ERR_CORRUPT;
    }
    uint32_t w = (uint32_t)features.width;
    uint32_t h = (uint32_t)features.height;
    int lim = check_source_limits(w, h, max_w, max_h, max_pixels);
    if (lim != IMG_OK) return lim;

    uint32_t orient = 1;
    WebPData wp_data = { data, len };
    WebPDemuxer *demux = WebPDemux(&wp_data);
    if (!demux) return IMG_ERR_CORRUPT;

    WebPChunkIterator exif_iter;
    if (WebPDemuxGetChunk(demux, "EXIF", 1, &exif_iter)) {
        orient = parse_exif_orientation(exif_iter.chunk.bytes, exif_iter.chunk.size);
        WebPDemuxReleaseChunkIterator(&exif_iter);
    }

    if (features.has_animation) {
        WebPIterator frame;
        if (!WebPDemuxGetFrame(demux, 1, &frame)) {
            WebPDemuxDelete(demux);
            return IMG_ERR_CORRUPT;
        }
        int fw = 0, fh = 0;
        if (frame.width <= 0 || frame.height <= 0 ||
            check_source_limits((uint32_t)frame.width, (uint32_t)frame.height, max_w, max_h, max_pixels) != IMG_OK ||
            !WebPGetInfo(frame.fragment.bytes, frame.fragment.size, &fw, &fh) ||
            fw <= 0 || fh <= 0) {
            WebPDemuxReleaseIterator(&frame);
            WebPDemuxDelete(demux);
            return IMG_ERR_LIMIT;
        }
        int flim = check_source_limits((uint32_t)fw, (uint32_t)fh, max_w, max_h, max_pixels);
        if (flim != IMG_OK) {
            WebPDemuxReleaseIterator(&frame);
            WebPDemuxDelete(demux);
            return flim;
        }
        if (!decode_pixels) {
            WebPDemuxReleaseIterator(&frame);
            WebPDemuxDelete(demux);
            *out_w = w;
            *out_h = h;
            *out_orient = orient;
            return IMG_OK;
        }
        size_t stride = (size_t)w * 4;
        size_t total_bytes = (size_t)h * stride;
        size_t fstride = (size_t)fw * 4;
        size_t fbytes = (size_t)fh * fstride;
        if (stride > (size_t)INT_MAX || fstride > (size_t)INT_MAX) {
            WebPDemuxReleaseIterator(&frame);
            WebPDemuxDelete(demux);
            return IMG_ERR_LIMIT;
        }
        uint8_t *rgba = (uint8_t *)calloc(1, total_bytes);
        uint8_t *decoded = (uint8_t *)malloc(fbytes);
        if (!rgba || !decoded) {
            free(decoded);
            free(rgba);
            WebPDemuxReleaseIterator(&frame);
            WebPDemuxDelete(demux);
            return IMG_ERR_NOMEM;
        }
        if (!WebPDecodeRGBAInto(frame.fragment.bytes, frame.fragment.size, decoded, fbytes, (int)fstride)) {
            free(decoded);
            free(rgba);
            WebPDemuxReleaseIterator(&frame);
            WebPDemuxDelete(demux);
            return IMG_ERR_CORRUPT;
        }
        int x0 = frame.x_offset;
        int y0 = frame.y_offset;
        for (int fy = 0; fy < fh; fy++) {
            int dy = y0 + fy;
            if (dy < 0 || (uint32_t)dy >= h) continue;
            for (int fx = 0; fx < fw; fx++) {
                int dx = x0 + fx;
                if (dx < 0 || (uint32_t)dx >= w) continue;
                memcpy(rgba + ((size_t)dy * w + (size_t)dx) * 4, decoded + ((size_t)fy * (size_t)fw + (size_t)fx) * 4, 4);
            }
        }
        free(decoded);
        WebPDemuxReleaseIterator(&frame);
        WebPDemuxDelete(demux);
        *out_w = w;
        *out_h = h;
        *out_orient = orient;
        *out_rgba = rgba;
        return IMG_OK;
    }

    if (!decode_pixels) {
        WebPDemuxDelete(demux);
        *out_w = w;
        *out_h = h;
        *out_orient = orient;
        return IMG_OK;
    }

    size_t stride = (size_t)w * 4;
    size_t total_bytes = (size_t)h * stride;
    if (stride > (size_t)INT_MAX) {
        WebPDemuxDelete(demux);
        return IMG_ERR_LIMIT;
    }
    uint8_t *rgba = (uint8_t *)malloc(total_bytes);
    if (!rgba) {
        WebPDemuxDelete(demux);
        return IMG_ERR_NOMEM;
    }

    if (!WebPDecodeRGBAInto(data, len, rgba, total_bytes, (int)stride)) {
        free(rgba);
        WebPDemuxDelete(demux);
        return IMG_ERR_CORRUPT;
    }

    WebPDemuxDelete(demux);
    *out_w = w;
    *out_h = h;
    *out_orient = orient;
    *out_rgba = rgba;
    return IMG_OK;
}

static int detect_and_decode(
    const uint8_t *data, size_t len,
    uint32_t max_w, uint32_t max_h, uint64_t max_pixels,
    int decode_pixels,
    uint32_t *out_w, uint32_t *out_h, uint32_t *out_orient,
    uint8_t **out_rgba
) {
    if (!data || len < 8) return IMG_ERR_INVALID;
    if (data[0] == 137 && data[1] == 80 && data[2] == 78 && data[3] == 71 &&
        data[4] == 13 && data[5] == 10 && data[6] == 26 && data[7] == 10) {
        return decode_or_probe_png(data, len, max_w, max_h, max_pixels, decode_pixels, out_w, out_h, out_orient, out_rgba);
    }
    if (data[0] == 255 && data[1] == 216 && data[2] == 255) {
        return decode_or_probe_jpeg(data, len, max_w, max_h, max_pixels, decode_pixels, out_w, out_h, out_orient, out_rgba);
    }
    if (len >= 12 && memcmp(data, "RIFF", 4) == 0 && memcmp(data + 8, "WEBP", 4) == 0) {
        return decode_or_probe_webp(data, len, max_w, max_h, max_pixels, decode_pixels, out_w, out_h, out_orient, out_rgba);
    }
    return IMG_ERR_INVALID;
}

// --- EXIF Orientation normalization ---

static int apply_orientation(uint8_t **rgba_io, uint32_t *w_io, uint32_t *h_io, uint32_t orient) {
    if (orient <= 1 || orient > 8) return IMG_OK;
    uint32_t sw = *w_io;
    uint32_t sh = *h_io;
    uint32_t dw = (orient >= 5) ? sh : sw;
    uint32_t dh = (orient >= 5) ? sw : sh;
    uint8_t *src = *rgba_io;
    uint8_t *dst = (uint8_t *)malloc((size_t)dw * (size_t)dh * 4);
    if (!dst) return IMG_ERR_NOMEM;

    for (uint32_t y = 0; y < sh; y++) {
        for (uint32_t x = 0; x < sw; x++) {
            uint32_t dx = x;
            uint32_t dy = y;
            switch (orient) {
                case 2: dx = sw - 1 - x; dy = y; break;
                case 3: dx = sw - 1 - x; dy = sh - 1 - y; break;
                case 4: dx = x; dy = sh - 1 - y; break;
                case 5: dx = y; dy = x; break;
                case 6: dx = sh - 1 - y; dy = x; break;
                case 7: dx = sh - 1 - y; dy = sw - 1 - x; break;
                case 8: dx = y; dy = sw - 1 - x; break;
                default: break;
            }
            memcpy(dst + ((size_t)dy * dw + (size_t)dx) * 4, src + ((size_t)y * sw + (size_t)x) * 4, 4);
        }
    }

    free(src);
    *rgba_io = dst;
    *w_io = dw;
    *h_io = dh;
    return IMG_OK;
}

// --- Crop & Area-Preserving Resampling ---

static int64_t clamp_i64(int64_t v, int64_t lo, int64_t hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static void compute_plan(
    uint32_t src_w, uint32_t src_h,
    uint32_t max_w, uint32_t max_h,
    uint32_t fit_mode, double focal_x, double focal_y,
    uint32_t *crop_x, uint32_t *crop_y, uint32_t *crop_w, uint32_t *crop_h,
    uint32_t *dst_w, uint32_t *dst_h
) {
    if (fit_mode == FIT_CONTAIN) {
        *crop_x = 0;
        *crop_y = 0;
        *crop_w = src_w;
        *crop_h = src_h;
        if (src_w <= max_w && src_h <= max_h) {
            *dst_w = src_w;
            *dst_h = src_h;
        } else {
            double sw = (double)max_w / (double)src_w;
            double sh = (double)max_h / (double)src_h;
            double s = sw < sh ? sw : sh;
            *dst_w = (uint32_t)clamp_i64(llround((double)src_w * s), 1, (int64_t)max_w);
            *dst_h = (uint32_t)clamp_i64(llround((double)src_h * s), 1, (int64_t)max_h);
        }
        return;
    }

    if (fit_mode == FIT_COVER) {
        uint32_t dw, dh;
        if (src_w >= max_w && src_h >= max_h) {
            dw = max_w;
            dh = max_h;
        } else {
            double sw = (double)src_w / (double)max_w;
            double sh = (double)src_h / (double)max_h;
            double s = sw < sh ? sw : sh;
            dw = (uint32_t)clamp_i64(llround((double)max_w * s), 1, (int64_t)src_w);
            dh = (uint32_t)clamp_i64(llround((double)max_h * s), 1, (int64_t)src_h);
        }
        uint32_t cw, ch;
        if ((uint64_t)src_w * (uint64_t)dh > (uint64_t)src_h * (uint64_t)dw) {
            ch = src_h;
            cw = (uint32_t)clamp_i64(llround((double)src_h * (double)dw / (double)dh), 1, (int64_t)src_w);
        } else {
            cw = src_w;
            ch = (uint32_t)clamp_i64(llround((double)src_w * (double)dh / (double)dw), 1, (int64_t)src_h);
        }
        *dst_w = dw;
        *dst_h = dh;
        *crop_w = cw;
        *crop_h = ch;
        *crop_x = (uint32_t)clamp_i64(llround(focal_x * (double)src_w - (double)cw / 2.0), 0, (int64_t)(src_w - cw));
        *crop_y = (uint32_t)clamp_i64(llround(focal_y * (double)src_h - (double)ch / 2.0), 0, (int64_t)(src_h - ch));
        return;
    }

    // FIT_CROP
    uint32_t cw = src_w < max_w ? src_w : max_w;
    uint32_t ch = src_h < max_h ? src_h : max_h;
    *crop_w = cw;
    *crop_h = ch;
    *dst_w = cw;
    *dst_h = ch;
    *crop_x = (uint32_t)clamp_i64(llround(focal_x * (double)src_w - (double)cw / 2.0), 0, (int64_t)(src_w - cw));
    *crop_y = (uint32_t)clamp_i64(llround(focal_y * (double)src_h - (double)ch / 2.0), 0, (int64_t)(src_h - ch));
}

static uint8_t clamp_u8(double v) {
    if (v <= 0.0) return 0;
    if (v >= 255.0) return 255;
    return (uint8_t)llround(v);
}

// Separable area-preserving tent filter in premultiplied RGBA (zero ringing on flat colors).
static int crop_and_resize(
    const uint8_t *src, uint32_t src_w, uint32_t src_h,
    uint32_t cx, uint32_t cy, uint32_t cw, uint32_t ch,
    uint32_t dw, uint32_t dh,
    uint8_t **out_rgba
) {
    (void)src_h;
    uint8_t *dst = (uint8_t *)malloc((size_t)dw * (size_t)dh * 4);
    if (!dst) return IMG_ERR_NOMEM;

    if (cw == dw && ch == dh) {
        for (uint32_t y = 0; y < dh; y++) {
            const uint8_t *srow = src + ((size_t)(cy + y) * src_w + cx) * 4;
            memcpy(dst + (size_t)y * dw * 4, srow, (size_t)dw * 4);
        }
        *out_rgba = dst;
        return IMG_OK;
    }

    // Horizontal pass: (cw x ch) -> tmp (dw x ch) in premultiplied float RGBA.
    float *tmp = (float *)malloc((size_t)dw * (size_t)ch * 4 * sizeof(float));
    if (!tmp) {
        free(dst);
        return IMG_ERR_NOMEM;
    }

    double scale_x = (double)cw / (double)dw;
    double radius_x = scale_x > 1.0 ? scale_x : 1.0;

    for (uint32_t x = 0; x < dw; x++) {
        double center = ((double)x + 0.5) * scale_x - 0.5;
        int64_t left = (int64_t)floor(center - radius_x);
        int64_t right = (int64_t)ceil(center + radius_x);
        if (left < 0) left = 0;
        if (right >= (int64_t)cw) right = (int64_t)cw - 1;

        for (uint32_t y = 0; y < ch; y++) {
            const uint8_t *srow = src + ((size_t)(cy + y) * src_w + cx) * 4;
            double acc[4] = { 0.0, 0.0, 0.0, 0.0 };
            double wsum = 0.0;
            for (int64_t sx = left; sx <= right; sx++) {
                double dist = fabs(((double)sx - center) / radius_x);
                double w = 1.0 - dist;
                if (w <= 0.0) continue;
                const uint8_t *px = srow + (size_t)sx * 4;
                double a = (double)px[3] / 255.0;
                acc[0] += w * (double)px[0] * a;
                acc[1] += w * (double)px[1] * a;
                acc[2] += w * (double)px[2] * a;
                acc[3] += w * (double)px[3];
                wsum += w;
            }
            float *out_p = tmp + ((size_t)y * dw + x) * 4;
            if (wsum > 0.0) {
                out_p[0] = (float)(acc[0] / wsum);
                out_p[1] = (float)(acc[1] / wsum);
                out_p[2] = (float)(acc[2] / wsum);
                out_p[3] = (float)(acc[3] / wsum);
            } else {
                out_p[0] = out_p[1] = out_p[2] = out_p[3] = 0.0f;
            }
        }
    }

    // Vertical pass: tmp (dw x ch) -> dst (dw x dh), unpremultiplying alpha.
    double scale_y = (double)ch / (double)dh;
    double radius_y = scale_y > 1.0 ? scale_y : 1.0;

    for (uint32_t y = 0; y < dh; y++) {
        double center = ((double)y + 0.5) * scale_y - 0.5;
        int64_t top = (int64_t)floor(center - radius_y);
        int64_t bottom = (int64_t)ceil(center + radius_y);
        if (top < 0) top = 0;
        if (bottom >= (int64_t)ch) bottom = (int64_t)ch - 1;

        for (uint32_t x = 0; x < dw; x++) {
            double acc[4] = { 0.0, 0.0, 0.0, 0.0 };
            double wsum = 0.0;
            for (int64_t sy = top; sy <= bottom; sy++) {
                double dist = fabs(((double)sy - center) / radius_y);
                double w = 1.0 - dist;
                if (w <= 0.0) continue;
                const float *px = tmp + ((size_t)sy * dw + x) * 4;
                acc[0] += w * (double)px[0];
                acc[1] += w * (double)px[1];
                acc[2] += w * (double)px[2];
                acc[3] += w * (double)px[3];
                wsum += w;
            }
            uint8_t *out_p = dst + ((size_t)y * dw + x) * 4;
            if (wsum > 0.0) {
                double a255 = acc[3] / wsum;
                double a = a255 / 255.0;
                if (a > 1e-6) {
                    out_p[0] = clamp_u8((acc[0] / wsum) / a);
                    out_p[1] = clamp_u8((acc[1] / wsum) / a);
                    out_p[2] = clamp_u8((acc[2] / wsum) / a);
                    out_p[3] = clamp_u8(a255);
                } else {
                    out_p[0] = out_p[1] = out_p[2] = out_p[3] = 0;
                }
            } else {
                out_p[0] = out_p[1] = out_p[2] = out_p[3] = 0;
            }
        }
    }

    free(tmp);
    *out_rgba = dst;
    return IMG_OK;
}

// --- Metadata-stripped encoders ---

static int has_transparency(const uint8_t *rgba, uint32_t w, uint32_t h) {
    size_t count = (size_t)w * (size_t)h;
    for (size_t i = 0; i < count; i++) {
        if (rgba[i * 4 + 3] != 255) return 1;
    }
    return 0;
}

static int encode_webp(const uint8_t *rgba, uint32_t w, uint32_t h, uint32_t quality, uint8_t **out_data, size_t *out_len) {
    uint8_t *webp_buf = NULL;
    size_t webp_len = 0;
    if (has_transparency(rgba, w, h)) {
        webp_len = WebPEncodeRGBA(rgba, (int)w, (int)h, (int)(w * 4), (float)quality, &webp_buf);
    } else {
        uint8_t *rgb = (uint8_t *)malloc((size_t)w * (size_t)h * 3);
        if (!rgb) return IMG_ERR_NOMEM;
        size_t count = (size_t)w * (size_t)h;
        for (size_t i = 0; i < count; i++) {
            rgb[i * 3 + 0] = rgba[i * 4 + 0];
            rgb[i * 3 + 1] = rgba[i * 4 + 1];
            rgb[i * 3 + 2] = rgba[i * 4 + 2];
        }
        webp_len = WebPEncodeRGB(rgb, (int)w, (int)h, (int)(w * 3), (float)quality, &webp_buf);
        free(rgb);
    }
    if (!webp_buf || webp_len == 0) {
        if (webp_buf) WebPFree(webp_buf);
        return IMG_ERR_CORRUPT;
    }
    uint8_t *copy = (uint8_t *)malloc(webp_len);
    if (!copy) {
        WebPFree(webp_buf);
        return IMG_ERR_NOMEM;
    }
    memcpy(copy, webp_buf, webp_len);
    WebPFree(webp_buf);
    *out_data = copy;
    *out_len = webp_len;
    return IMG_OK;
}

typedef struct {
    unsigned char *mem;
    unsigned long size;
} JpegMemOut;

static int encode_jpeg(const uint8_t *rgba, uint32_t w, uint32_t h, uint32_t quality, uint8_t **out_data, size_t *out_len) {
    struct jpeg_compress_struct cinfo;
    JpegErrMgr jerr;
    JpegMemOut out = { NULL, 0 };
    uint8_t *volatile row_rgb = NULL;

    cinfo.err = jpeg_std_error(&jerr.pub);
    jerr.pub.error_exit = jpeg_err_exit_cb;
    jerr.pub.output_message = jpeg_silent_output_cb;

    if (setjmp(jerr.env)) {
        free(row_rgb);
        free(out.mem);
        jpeg_destroy_compress(&cinfo);
        return IMG_ERR_CORRUPT;
    }

    jpeg_create_compress(&cinfo);
    jpeg_mem_dest(&cinfo, &out.mem, &out.size);

    cinfo.image_width = w;
    cinfo.image_height = h;
    cinfo.input_components = 3;
    cinfo.in_color_space = JCS_RGB;
    jpeg_set_defaults(&cinfo);
    cinfo.write_JFIF_header = TRUE;
    cinfo.write_Adobe_marker = FALSE;
    jpeg_set_quality(&cinfo, (int)quality, TRUE);

    row_rgb = (uint8_t *)malloc((size_t)w * 3);
    if (!row_rgb) {
        jpeg_destroy_compress(&cinfo);
        free(out.mem);
        return IMG_ERR_NOMEM;
    }

    jpeg_start_compress(&cinfo, TRUE);
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *srow = rgba + (size_t)y * (size_t)w * 4;
        for (uint32_t x = 0; x < w; x++) {
            uint32_t a = srow[x * 4 + 3];
            if (a == 255) {
                row_rgb[x * 3 + 0] = srow[x * 4 + 0];
                row_rgb[x * 3 + 1] = srow[x * 4 + 1];
                row_rgb[x * 3 + 2] = srow[x * 4 + 2];
            } else {
                uint32_t inv = 255 - a;
                row_rgb[x * 3 + 0] = (uint8_t)((srow[x * 4 + 0] * a + 255 * inv + 127) / 255);
                row_rgb[x * 3 + 1] = (uint8_t)((srow[x * 4 + 1] * a + 255 * inv + 127) / 255);
                row_rgb[x * 3 + 2] = (uint8_t)((srow[x * 4 + 2] * a + 255 * inv + 127) / 255);
            }
        }
        JSAMPROW ptr = row_rgb;
        jpeg_write_scanlines(&cinfo, &ptr, 1);
    }
    jpeg_finish_compress(&cinfo);
    jpeg_destroy_compress(&cinfo);
    free(row_rgb);

    if (!out.mem || out.size == 0) {
        free(out.mem);
        return IMG_ERR_CORRUPT;
    }
    *out_data = (uint8_t *)out.mem;
    *out_len = (size_t)out.size;
    return IMG_OK;
}

static void png_mem_write_cb(png_structp png_ptr, png_bytep src, png_size_t count) {
    GrowBuf *gb = (GrowBuf *)png_get_io_ptr(png_ptr);
    if (!gb || gb->failed) {
        png_error(png_ptr, "write error");
        return;
    }
    if (count > SIZE_MAX - gb->len) {
        gb->failed = 1;
        png_error(png_ptr, "overflow");
        return;
    }
    size_t need = gb->len + count;
    if (need > gb->cap) {
        size_t next = gb->cap ? gb->cap * 2 : 4096;
        while (next < need) {
            if (next > SIZE_MAX / 2) {
                next = need;
                break;
            }
            next *= 2;
        }
        uint8_t *grown = (uint8_t *)realloc(gb->data, next);
        if (!grown) {
            gb->failed = 1;
            png_error(png_ptr, "oom");
            return;
        }
        gb->data = grown;
        gb->cap = next;
    }
    memcpy(gb->data + gb->len, src, count);
    gb->len += count;
}

static void png_mem_flush_cb(png_structp png_ptr) {
    (void)png_ptr;
}

static int encode_png(const uint8_t *rgba, uint32_t w, uint32_t h, uint8_t **out_data, size_t *out_len) {
    png_structp png_ptr = png_create_write_struct(PNG_LIBPNG_VER_STRING, NULL, NULL, png_silent_warning_cb);
    if (!png_ptr) return IMG_ERR_NOMEM;
    png_infop info_ptr = png_create_info_struct(png_ptr);
    if (!info_ptr) {
        png_destroy_write_struct(&png_ptr, NULL);
        return IMG_ERR_NOMEM;
    }

    GrowBuf gb = { NULL, 0, 0, 0 };
    uint8_t *volatile rgb_buf = NULL;
    png_bytep *volatile rows = NULL;

    if (setjmp(png_jmpbuf(png_ptr))) {
        free(rows);
        free(rgb_buf);
        free(gb.data);
        png_destroy_write_struct(&png_ptr, &info_ptr);
        return gb.failed ? IMG_ERR_NOMEM : IMG_ERR_CORRUPT;
    }

    png_set_write_fn(png_ptr, &gb, png_mem_write_cb, png_mem_flush_cb);
    int alpha = has_transparency(rgba, w, h);
    png_set_IHDR(
        png_ptr, info_ptr, w, h, 8,
        alpha ? PNG_COLOR_TYPE_RGBA : PNG_COLOR_TYPE_RGB,
        PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_BASE, PNG_FILTER_TYPE_BASE
    );
    png_write_info(png_ptr, info_ptr);

    rows = (png_bytep *)malloc((size_t)h * sizeof(png_bytep));
    if (!rows) {
        png_destroy_write_struct(&png_ptr, &info_ptr);
        free(gb.data);
        return IMG_ERR_NOMEM;
    }

    if (alpha) {
        for (uint32_t y = 0; y < h; y++) {
            rows[y] = (png_bytep)(rgba + (size_t)y * (size_t)w * 4);
        }
    } else {
        rgb_buf = (uint8_t *)malloc((size_t)w * (size_t)h * 3);
        if (!rgb_buf) {
            free(rows);
            png_destroy_write_struct(&png_ptr, &info_ptr);
            free(gb.data);
            return IMG_ERR_NOMEM;
        }
        size_t count = (size_t)w * (size_t)h;
        for (size_t i = 0; i < count; i++) {
            rgb_buf[i * 3 + 0] = rgba[i * 4 + 0];
            rgb_buf[i * 3 + 1] = rgba[i * 4 + 1];
            rgb_buf[i * 3 + 2] = rgba[i * 4 + 2];
        }
        for (uint32_t y = 0; y < h; y++) {
            rows[y] = rgb_buf + (size_t)y * (size_t)w * 3;
        }
    }

    png_write_image(png_ptr, rows);
    png_write_end(png_ptr, NULL);

    free(rows);
    free(rgb_buf);
    png_destroy_write_struct(&png_ptr, &info_ptr);

    *out_data = gb.data;
    *out_len = gb.len;
    return IMG_OK;
}

// --- Exported C FFI surface ---

int sanguine_image_probe(
    const uint8_t *data, size_t len,
    uint32_t max_w, uint32_t max_h, uint64_t max_pixels,
    SanguineProbeOut *out
) {
    if (!data || !out) return IMG_ERR_INVALID;
    out->width = 0;
    out->height = 0;
    out->orient = 1;
    uint32_t w = 0, h = 0, orient = 1;
    int rc = detect_and_decode(data, len, max_w, max_h, max_pixels, 0, &w, &h, &orient, NULL);
    if (rc != IMG_OK) return rc;
    if (orient >= 5 && orient <= 8) {
        out->width = h;
        out->height = w;
    } else {
        out->width = w;
        out->height = h;
    }
    out->orient = orient;
    return IMG_OK;
}

int sanguine_image_transform(
    const uint8_t *in_data, size_t in_len,
    const SanguineTransformParams *params,
    SanguineTransformOut *out
) {
    if (!in_data || !params || !out) return IMG_ERR_INVALID;
    out->handle = 0;
    out->len = 0;
    out->width = 0;
    out->height = 0;

    if (params->target_w == 0 || params->target_h == 0 ||
        params->target_w > params->max_output_w || params->target_h > params->max_output_h ||
        params->quality < 1 || params->quality > 100 ||
        params->fit_mode > FIT_CROP || params->out_format > FMT_PNG ||
        !isfinite(params->focal_x) || !isfinite(params->focal_y) ||
        params->focal_x < 0.0 || params->focal_x > 1.0 ||
        params->focal_y < 0.0 || params->focal_y > 1.0) {
        return IMG_ERR_INVALID;
    }

    uint32_t sw = 0, sh = 0, orient = 1;
    uint8_t *rgba = NULL;
    int rc = detect_and_decode(
        in_data, in_len,
        params->max_source_w, params->max_source_h, params->max_source_pixels,
        1, &sw, &sh, &orient, &rgba
    );
    if (rc != IMG_OK) return rc;

    rc = apply_orientation(&rgba, &sw, &sh, orient);
    if (rc != IMG_OK) {
        free(rgba);
        return rc;
    }

    uint32_t cx = 0, cy = 0, cw = 0, ch = 0, dw = 0, dh = 0;
    compute_plan(sw, sh, params->target_w, params->target_h, params->fit_mode,
                 params->focal_x, params->focal_y, &cx, &cy, &cw, &ch, &dw, &dh);

    if (dw == 0 || dh == 0 || dw > params->max_output_w || dh > params->max_output_h) {
        free(rgba);
        return IMG_ERR_LIMIT;
    }

    uint8_t *resized = NULL;
    rc = crop_and_resize(rgba, sw, sh, cx, cy, cw, ch, dw, dh, &resized);
    free(rgba);
    if (rc != IMG_OK) return rc;

    uint8_t *encoded = NULL;
    size_t encoded_len = 0;
    switch (params->out_format) {
        case FMT_WEBP:
            rc = encode_webp(resized, dw, dh, params->quality, &encoded, &encoded_len);
            break;
        case FMT_JPEG:
            rc = encode_jpeg(resized, dw, dh, params->quality, &encoded, &encoded_len);
            break;
        case FMT_PNG:
            rc = encode_png(resized, dw, dh, &encoded, &encoded_len);
            break;
        default:
            rc = IMG_ERR_INVALID;
            break;
    }
    free(resized);
    if (rc != IMG_OK) return rc;

    out->handle = (uintptr_t)encoded;
    out->len = (uint64_t)encoded_len;
    out->width = dw;
    out->height = dh;
    return IMG_OK;
}

int sanguine_image_copy(uintptr_t handle, uint8_t *dst, size_t len) {
    if (!handle) return IMG_ERR_INVALID;
    if (len > 0) {
        if (!dst) return IMG_ERR_INVALID;
        memcpy(dst, (const void *)handle, len);
    }
    return IMG_OK;
}

void sanguine_image_free(uintptr_t handle) {
    if (handle) {
        free((void *)handle);
    }
}
