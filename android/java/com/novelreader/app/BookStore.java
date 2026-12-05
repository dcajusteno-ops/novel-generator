package com.novelreader.app;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;

/**
 * 书架存储。一本书一个 JSON 文件，格式与 PC 端 src/core/phone/book.ts 一致：
 * { format:"novel-reader-book", version:1, bookId, title, syncedAt, lastRead, chapters:[...] }
 *
 * 每章带 baseHash（上一次从电脑收到时的正文 sha256），用来判断「只有手机改过」还是「双方都改过」。
 */
public class BookStore {
    public static final String FORMAT = "novel-reader-book";
    public static final int VERSION = 1;

    private final File dir;
    private final SharedPreferences prefs;

    public BookStore(Context ctx) {
        dir = new File(ctx.getFilesDir(), "books");
        if (!dir.exists()) dir.mkdirs();
        prefs = ctx.getSharedPreferences("novel-reader", Context.MODE_PRIVATE);
    }

    public SharedPreferences prefs() {
        return prefs;
    }

    /** 首次启动生成 4 位 PIN，之后保持不变。 */
    public String pin() {
        String p = prefs.getString("pin", "");
        if (p == null || p.length() != 4) {
            p = String.format("%04d", new SecureRandom().nextInt(10000));
            prefs.edit().putString("pin", p).apply();
        }
        return p;
    }

    public boolean lanEnabled() {
        return prefs.getBoolean("lanEnabled", true);
    }

    public void setLanEnabled(boolean on) {
        prefs.edit().putBoolean("lanEnabled", on).apply();
    }

    private File fileOf(String bookId) {
        return new File(dir, safeName(bookId) + ".json");
    }

    private static String safeName(String s) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length() && sb.length() < 64; i++) {
            char c = s.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
                sb.append(c);
            } else {
                sb.append('_');
            }
        }
        return sb.length() == 0 ? "book" : sb.toString();
    }

    public JSONArray listBooks() throws IOException, JSONException {
        JSONArray out = new JSONArray();
        File[] files = dir.listFiles();
        if (files == null) return out;
        for (File f : files) {
            if (!f.getName().endsWith(".json")) continue;
            try {
                JSONObject book = readFile(f);
                JSONObject item = new JSONObject();
                item.put("bookId", book.optString("bookId", ""));
                item.put("title", book.optString("title", "未命名"));
                item.put("chapters", book.optJSONArray("chapters") == null ? 0 : book.getJSONArray("chapters").length());
                item.put("updatedAt", book.optLong("updatedAt", 0L));
                out.put(item);
            } catch (Exception ignored) {
                // 坏文件不影响其他书
            }
        }
        return out;
    }

    public boolean exists(String bookId) {
        return fileOf(bookId).exists();
    }

    public JSONObject readBook(String bookId) throws IOException, JSONException {
        File f = fileOf(bookId);
        if (!f.exists()) throw new IOException("BOOK_NOT_FOUND");
        return readFile(f);
    }

    public void writeBook(String bookId, JSONObject book) throws IOException {
        JSONObject normalized = normalize(book);
        File f = fileOf(bookId);
        File tmp = new File(f.getPath() + ".tmp");
        FileOutputStream fos = new FileOutputStream(tmp);
        try {
            fos.write(normalized.toString().getBytes(StandardCharsets.UTF_8));
            fos.flush();
            fos.getFD().sync();
        } finally {
            fos.close();
        }
        if (f.exists()) {
            File bak = new File(f.getPath() + ".bak");
            if (bak.exists()) bak.delete();
            f.renameTo(bak);
        }
        if (!tmp.renameTo(f)) {
            tmp.delete();
            throw new IOException("写入失败");
        }
    }

    private JSONObject readFile(File f) throws IOException, JSONException {
        FileInputStream fis = new FileInputStream(f);
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
        } finally {
            fis.close();
        }
        return new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
    }

    /** 校验并补默认字段。 */
    public static JSONObject normalize(JSONObject book) throws IOException {
        try {
            if (!FORMAT.equals(book.optString("format", ""))) throw new IOException("不是阅读器书文件");
            if (book.optInt("version", 0) != VERSION) throw new IOException("书文件版本不受支持");
            String bookId = book.optString("bookId", "");
            if (bookId.length() == 0) throw new IOException("书文件缺少 bookId");
            JSONArray chapters = book.optJSONArray("chapters");
            if (chapters == null) throw new IOException("书文件缺少章节");
            for (int i = 0; i < chapters.length(); i++) {
                JSONObject c = chapters.getJSONObject(i);
                if (c.optInt("chapterIdx", 0) <= 0) throw new IOException("章节号不合法");
                if (c.isNull("baseHash")) c.put("baseHash", JSONObject.NULL);
            }
            if (!book.has("lastRead")) book.put("lastRead", JSONObject.NULL);
            if (!book.has("syncedAt")) book.put("syncedAt", System.currentTimeMillis());
            if (!book.has("updatedAt")) book.put("updatedAt", System.currentTimeMillis());
            return book;
        } catch (JSONException e) {
            throw new IOException(e.getMessage());
        }
    }

    public static String sha256(String text) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : digest) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    public static int countWords(String content) {
        int n = 0;
        for (int i = 0; i < content.length(); ) {
            int cp = content.codePointAt(i);
            i += Character.charCount(cp);
            if (!Character.isWhitespace(cp)) n++;
        }
        return n;
    }

    /**
     * 合并电脑推来的书。规则：
     * - 手机上没这一章 → 新增，baseHash=新内容 hash；
     * - 手机内容 == baseHash（手机没动过）→ 直接覆盖，更新 baseHash；
     * - 手机内容 == 新内容 → 只刷新 baseHash，算未变；
     * - 否则冲突：保留手机版，除非 force 才覆盖。
     */
    public JSONObject importBook(JSONObject incoming, boolean force) throws IOException, JSONException {
        JSONObject book = normalize(incoming);
        String bookId = book.getString("bookId");
        int added = 0, updated = 0, unchanged = 0;
        JSONArray conflicts = new JSONArray();

        JSONObject existing = null;
        try {
            existing = readBook(bookId);
        } catch (IOException notFound) {
            existing = null;
        }

        if (existing == null) {
            book.put("syncedAt", System.currentTimeMillis());
            book.put("updatedAt", System.currentTimeMillis());
            writeBook(bookId, book);
            added = book.getJSONArray("chapters").length();
        } else {
            JSONArray localChapters = existing.optJSONArray("chapters");
            JSONArray incomingChapters = book.getJSONArray("chapters");
            java.util.Map<Integer, JSONObject> local = new java.util.HashMap<Integer, JSONObject>();
            if (localChapters != null) {
                for (int i = 0; i < localChapters.length(); i++) {
                    JSONObject c = localChapters.getJSONObject(i);
                    local.put(c.getInt("chapterIdx"), c);
                }
            }

            for (int i = 0; i < incomingChapters.length(); i++) {
                JSONObject in = incomingChapters.getJSONObject(i);
                int idx = in.getInt("chapterIdx");
                String content = in.optString("content", "");
                String newHash = sha256(content);
                JSONObject cur = local.get(idx);
                if (cur == null) {
                    in.put("baseHash", newHash);
                    local.put(idx, in);
                    added++;
                    continue;
                }
                String localContent = cur.optString("content", "");
                String localHash = sha256(localContent);
                if (newHash.equals(localHash)) {
                    cur.put("baseHash", newHash);
                    unchanged++;
                    continue;
                }
                boolean untouchedOnPhone = localHash.equals(cur.optString("baseHash", ""));
                if (untouchedOnPhone || force) {
                    cur.put("content", content);
                    cur.put("baseHash", newHash);
                    cur.put("updatedAt", in.optLong("updatedAt", System.currentTimeMillis()));
                    if (in.has("title") && !in.isNull("title")) cur.put("title", in.get("title"));
                    updated++;
                } else {
                    conflicts.put(idx);
                }
            }

            // 章节按章号排序
            java.util.List<Integer> keys = new java.util.ArrayList<Integer>(local.keySet());
            java.util.Collections.sort(keys);
            JSONArray mergedChapters = new JSONArray();
            for (Integer k : keys) mergedChapters.put(local.get(k));

            existing.put("chapters", mergedChapters);
            existing.put("title", book.optString("title", existing.optString("title", "")));
            existing.put("syncedAt", System.currentTimeMillis());
            existing.put("updatedAt", System.currentTimeMillis());
            writeBook(bookId, existing);
        }

        JSONObject result = new JSONObject();
        result.put("bookId", bookId);
        result.put("title", book.optString("title", ""));
        result.put("added", added);
        result.put("updated", updated);
        result.put("unchanged", unchanged);
        result.put("conflicts", conflicts);
        return result;
    }

    /** 手机在本机改了一章：只改正文，baseHash 保持不变（这样电脑才知道手机动过）。 */
    public JSONObject editChapter(String bookId, int chapterIdx, String content) throws IOException, JSONException {
        JSONObject book = readBook(bookId);
        JSONArray chapters = book.getJSONArray("chapters");
        JSONObject target = null;
        for (int i = 0; i < chapters.length(); i++) {
            JSONObject c = chapters.getJSONObject(i);
            if (c.getInt("chapterIdx") == chapterIdx) {
                target = c;
                break;
            }
        }
        if (target == null) throw new IOException("手机上没有这一章");
        String text = content == null ? "" : content.trim();
        if (text.length() == 0) throw new IOException("正文不能为空");
        target.put("content", text);
        target.put("updatedAt", System.currentTimeMillis());
        book.put("updatedAt", System.currentTimeMillis());
        writeBook(bookId, book);

        JSONObject result = new JSONObject();
        result.put("chapterIdx", chapterIdx);
        result.put("wordCount", countWords(text));
        return result;
    }

    public JSONObject setLastRead(String bookId, int chapterIdx, double ratio) throws IOException, JSONException {
        JSONObject book = readBook(bookId);
        JSONObject last = new JSONObject();
        last.put("chapterIdx", chapterIdx);
        last.put("ratio", Math.max(0d, Math.min(1d, ratio)));
        book.put("lastRead", last);
        writeBook(bookId, book);
        return last;
    }
}
