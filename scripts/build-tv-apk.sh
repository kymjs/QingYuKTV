#!/usr/bin/env bash
# 双击或在终端执行：打包可安装到电视/盒子的轻羽K歌 APK。
set -u

pause_if_needed() {
  if [[ "${JUNYAO_NO_PAUSE:-}" == "1" ]]; then
    return
  fi
  echo
  read -r -p "按回车键退出..." _
}

fail() {
  echo
  echo "打包失败: $*"
  pause_if_needed
  exit 1
}

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT" || fail "无法进入项目目录"

echo "========================================"
echo " 轻羽K歌 - 打包电视可用 APK"
echo "========================================"
echo "项目目录: $ROOT"

find_java_home() {
  if [[ -n "${JAVA_HOME:-}" && -x "$JAVA_HOME/bin/java" ]]; then
    printf '%s\n' "$JAVA_HOME"
    return
  fi
  if [[ "$(uname -s)" == "Darwin" && -x /usr/libexec/java_home ]]; then
    local mac_home
    mac_home="$(/usr/libexec/java_home -v 17 2>/dev/null || /usr/libexec/java_home 2>/dev/null || true)"
    if [[ -n "$mac_home" && -x "$mac_home/bin/java" ]]; then
      printf '%s\n' "$mac_home"
      return
    fi
  fi
  local candidates=(
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home"
    "$HOME/Applications/Android Studio.app/Contents/jbr/Contents/Home"
    "$HOME/.jdks/openjdk-17.0.2"
  )
  local c
  for c in "${candidates[@]}"; do
    if [[ -x "$c/bin/java" ]]; then
      printf '%s\n' "$c"
      return
    fi
  done
  if command -v java >/dev/null 2>&1; then
    local java_bin
    java_bin="$(command -v java)"
    if command -v readlink >/dev/null 2>&1; then
      java_bin="$(readlink "$java_bin" 2>/dev/null || printf '%s' "$java_bin")"
    fi
    printf '%s\n' "$(cd "$(dirname "$java_bin")/.." && pwd)"
    return
  fi
  return 1
}

find_android_sdk() {
  local candidates=(
    "${ANDROID_HOME:-}"
    "${ANDROID_SDK_ROOT:-}"
    "$HOME/Library/Android/sdk"
    "$HOME/Android/Sdk"
    "$HOME/Android/sdk"
  )
  local c
  for c in "${candidates[@]}"; do
    if [[ -n "$c" && -d "$c/platforms" ]]; then
      printf '%s\n' "$c"
      return
    fi
  done
  return 1
}

JAVA_HOME="$(find_java_home)" || fail "未找到 JDK。请安装 Android Studio 或 JDK 17。"
ANDROID_HOME="$(find_android_sdk)" || fail "未找到 Android SDK。请安装 Android Studio，并至少安装 Android SDK Platform 34。"
export JAVA_HOME ANDROID_HOME
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$JAVA_HOME/bin:$PATH"
echo "JAVA_HOME=$JAVA_HOME"
echo "ANDROID_HOME=$ANDROID_HOME"

if [[ -f "$ROOT/android-client/settings.gradle" || -x "$ROOT/android-client/gradlew" ]]; then
  PROJECT="$ROOT/android-client"
elif [[ -f "$ROOT/android-tv/settings.gradle" ]]; then
  PROJECT="$ROOT/android-tv"
else
  fail "找不到 Android 工程。请确认存在 android-client/ 或 android-tv/。"
fi
echo "Android 工程: $PROJECT"

printf 'sdk.dir=%s\n' "$ANDROID_HOME" > "$PROJECT/local.properties"

KEYSTORE_DIR="$PROJECT/keystore"
mkdir -p "$KEYSTORE_DIR"
STORE_FILE="$KEYSTORE_DIR/tv-release.jks"
if [[ ! -f "$STORE_FILE" ]]; then
  echo "首次打包，正在生成本地签名证书..."
  keytool -genkeypair -v \
    -keystore "$STORE_FILE" \
    -alias junyao \
    -keyalg RSA \
    -keysize 2048 \
    -validity 36500 \
    -storepass junyao-tv-local \
    -keypass junyao-tv-local \
    -dname "CN=Junyao KTV TV, OU=TV, O=JunyaoKTV, L=LAN, ST=LAN, C=CN" \
    || fail "生成签名证书失败"
fi
cat > "$KEYSTORE_DIR/keystore.properties" <<'EOF'
storeFile=keystore/tv-release.jks
storePassword=junyao-tv-local
keyAlias=junyao
keyPassword=junyao-tv-local
EOF

ensure_wrapper() {
  if [[ -f "$PROJECT/gradle/wrapper/gradle-wrapper.jar" && -x "$PROJECT/gradlew" ]]; then
    return
  fi
  echo "正在准备 Gradle Wrapper..."
  local tools_dir="$ROOT/.deploy/gradle-8.11.1"
  local zip_path="$ROOT/.deploy/gradle-8.11.1-bin.zip"
  mkdir -p "$ROOT/.deploy"
  local gradle_bin="$tools_dir/gradle-8.11.1/bin/gradle"
  if [[ ! -x "$gradle_bin" ]]; then
    local downloaded=0
    local url
    for url in \
      "https://services.gradle.org/distributions/gradle-8.11.1-bin.zip" \
      "https://mirrors.cloud.tencent.com/gradle/gradle-8.11.1-bin.zip"
    do
      echo "下载 Gradle: $url"
      if command -v curl >/dev/null 2>&1; then
        if curl -fL --retry 2 --connect-timeout 20 -o "$zip_path" "$url"; then
          downloaded=1
          break
        fi
      elif command -v wget >/dev/null 2>&1; then
        if wget -O "$zip_path" "$url"; then
          downloaded=1
          break
        fi
      fi
    done
    [[ "$downloaded" -eq 1 ]] || fail "无法下载 Gradle 8.11.1"
    rm -rf "$tools_dir"
    mkdir -p "$tools_dir"
    unzip -q "$zip_path" -d "$tools_dir" || fail "解压 Gradle 失败"
  fi
  (cd "$PROJECT" && "$gradle_bin" wrapper --gradle-version 8.11.1 --distribution-type bin) || fail "生成 Gradle Wrapper 失败"
  chmod +x "$PROJECT/gradlew" || true
}

ensure_wrapper

echo "开始编译 Release APK..."
(cd "$PROJECT" && ./gradlew --no-daemon assembleRelease) || fail "Gradle 打包失败"

DIST="$ROOT/dist"
mkdir -p "$DIST"
copied=0
while IFS= read -r apk; do
  [[ -n "$apk" ]] || continue
  base="$(basename "$apk")"
  if [[ "$base" == *player* || "$base" == *controller* ]]; then
    target="$DIST/$base"
  elif [[ "$copied" -eq 0 ]]; then
    target="$DIST/junyao-ktv-tv.apk"
  else
    target="$DIST/$base"
  fi
  cp "$apk" "$target"
  echo "已输出: $target"
  copied=$((copied + 1))
done <<EOF
$(find "$PROJECT" -path "*/outputs/apk/*" -name "*.apk" | awk '
  /\/release\// { rel[++r]=$0; next }
  { other[++o]=$0 }
  END {
    if (r > 0) { for (i=1;i<=r;i++) print rel[i] }
    else { for (i=1;i<=o;i++) print other[i] }
  }
')
EOF

[[ "$copied" -gt 0 ]] || fail "构建完成但没有找到 APK 产物"

echo
echo "打包完成。把 APK 拷到电视或盒子上安装即可。"
echo "首次打开请填写服务器地址，例如 http://局域网IP:8083/tv"
pause_if_needed
exit 0
