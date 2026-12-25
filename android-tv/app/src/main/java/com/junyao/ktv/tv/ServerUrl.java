package com.junyao.ktv.tv;

final class ServerUrl {
    static final String PREFS = "junyao_tv";
    static final String KEY_URL = "server_url";

    private ServerUrl() {}

    static String normalize(String raw) {
        if (raw == null) {
            return "";
        }
        String url = raw.trim();
        if (url.isEmpty()) {
            return "";
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            url = "http://" + url;
        }
        while (url.endsWith("/")) {
            url = url.substring(0, url.length() - 1);
        }
        if (url.endsWith("/tv") || url.contains("/tv/") || url.endsWith("/m") || url.endsWith("/admin")) {
            return url.endsWith("/tv") ? url + "/" : url;
        }
        return url + "/tv/";
    }
}
