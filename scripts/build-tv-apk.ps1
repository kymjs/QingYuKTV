# 双击或在终端执行：打包可安装到电视/盒子的轻羽K歌 APK。
$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

function Pause-IfNeeded {
    if ($env:JUNYAO_NO_PAUSE -eq '1') { return }
    Write-Host ''
    Write-Host '按回车键退出...'
    [void][System.Console]::ReadLine()
}

function Get-ProjectRoot {
    return (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
}

function Find-JavaHome {
    $candidates = @()
    if ($env:JAVA_HOME) { $candidates += $env:JAVA_HOME }
    $candidates += @(
        "$env:ProgramFiles\Android\Android Studio\jbr",
        "$env:LocalAppData\Programs\Android Studio\jbr",
        "$env:USERPROFILE\.jdks\openjdk-17.0.2"
    )
    $candidates += @(Get-ChildItem "$env:USERPROFILE\.jdks" -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    foreach ($jdkHome in $candidates) {
        if ($jdkHome -and (Test-Path (Join-Path $jdkHome 'bin\java.exe'))) {
            return $jdkHome
        }
    }
    $java = Get-Command java -ErrorAction SilentlyContinue
    if ($java) {
        $bin = Split-Path $java.Source -Parent
        return (Split-Path $bin -Parent)
    }
    throw '未找到 JDK。请安装 Android Studio 或 JDK 17，并确保 java 可用。'
}

function Find-AndroidSdk {
    $candidates = @(
        $env:ANDROID_HOME,
        $env:ANDROID_SDK_ROOT,
        "$env:LOCALAPPDATA\Android\Sdk",
        "$env:USERPROFILE\AppData\Local\Android\Sdk"
    )
    foreach ($sdk in $candidates) {
        if ($sdk -and (Test-Path (Join-Path $sdk 'platforms'))) {
            return $sdk
        }
    }
    throw '未找到 Android SDK。请安装 Android Studio，并至少安装 Android SDK Platform 34。'
}

function Write-LocalProperties([string]$ProjectDir, [string]$SdkDir) {
    $sdkUnix = ($SdkDir -replace '\\', '/')
    $content = "sdk.dir=$($sdkUnix -replace ':', '\:')"
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText((Join-Path $ProjectDir 'local.properties'), $content + "`n", $utf8NoBom)
}

function Ensure-Keystore([string]$ProjectDir, [string]$JavaHome) {
    $keystoreDir = Join-Path $ProjectDir 'keystore'
    New-Item -ItemType Directory -Force -Path $keystoreDir | Out-Null
    $storeFile = Join-Path $keystoreDir 'tv-release.jks'
    $propsFile = Join-Path $keystoreDir 'keystore.properties'
    $alias = 'junyao'
    $password = 'junyao-tv-local'

    if (-not (Test-Path $storeFile)) {
        $keytool = Join-Path $JavaHome 'bin\keytool.exe'
        if (-not (Test-Path $keytool)) { $keytool = 'keytool' }
        Write-Host '首次打包，正在生成本地签名证书...'
        & $keytool -genkeypair -v `
            -keystore $storeFile `
            -alias $alias `
            -keyalg RSA `
            -keysize 2048 `
            -validity 36500 `
            -storepass $password `
            -keypass $password `
            -dname 'CN=Junyao KTV TV, OU=TV, O=JunyaoKTV, L=LAN, ST=LAN, C=CN'
        if ($LASTEXITCODE -ne 0) { throw '生成签名证书失败' }
    }

    $props = @"
storeFile=keystore/tv-release.jks
storePassword=$password
keyAlias=$alias
keyPassword=$password
"@
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($propsFile, $props.Trim() + "`n", $utf8NoBom)
}

function Ensure-GradleWrapper([string]$ProjectDir) {
    $wrapperJar = Join-Path $ProjectDir 'gradle\wrapper\gradle-wrapper.jar'
    $gradlewBat = Join-Path $ProjectDir 'gradlew.bat'
    if ((Test-Path $wrapperJar) -and (Test-Path $gradlewBat)) { return }

    Write-Host '正在准备 Gradle Wrapper...'
    $toolsDir = Join-Path (Get-ProjectRoot) '.deploy\gradle-8.11.1'
    $zipPath = Join-Path (Get-ProjectRoot) '.deploy\gradle-8.11.1-bin.zip'
    New-Item -ItemType Directory -Force -Path (Split-Path $zipPath -Parent) | Out-Null

    $gradleBin = Join-Path $toolsDir 'gradle-8.11.1\bin\gradle.bat'
    if (-not (Test-Path $gradleBin)) {
        $urls = @(
            'https://services.gradle.org/distributions/gradle-8.11.1-bin.zip',
            'https://mirrors.cloud.tencent.com/gradle/gradle-8.11.1-bin.zip'
        )
        $downloaded = $false
        foreach ($url in $urls) {
            try {
                Write-Host "下载 Gradle: $url"
                Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing -TimeoutSec 180
                $downloaded = $true
                break
            } catch {
                Write-Host "下载失败: $($_.Exception.Message)"
            }
        }
        if (-not $downloaded) { throw '无法下载 Gradle 8.11.1' }
        if (Test-Path $toolsDir) { Remove-Item $toolsDir -Recurse -Force }
        Expand-Archive -Path $zipPath -DestinationPath $toolsDir -Force
    }

    Push-Location $ProjectDir
    try {
        & $gradleBin wrapper --gradle-version 8.11.1 --distribution-type bin
        if ($LASTEXITCODE -ne 0) { throw '生成 Gradle Wrapper 失败' }
    } finally {
        Pop-Location
    }
}

function Find-AndroidProject([string]$Root) {
    $client = Join-Path $Root 'android-client'
    if ((Test-Path (Join-Path $client 'gradlew.bat')) -or (Test-Path (Join-Path $client 'gradlew')) -or (Test-Path (Join-Path $client 'settings.gradle'))) {
        return $client
    }
    $tv = Join-Path $Root 'android-tv'
    if (Test-Path (Join-Path $tv 'settings.gradle')) {
        return $tv
    }
    throw '找不到 Android 工程。请确认存在 android-client/ 或 android-tv/。'
}

function Copy-BuiltApks([string]$ProjectDir, [string]$DistDir) {
    New-Item -ItemType Directory -Force -Path $DistDir | Out-Null
    $apks = @()
    $searchRoots = @(
        (Join-Path $ProjectDir 'app\build\outputs\apk'),
        (Join-Path $ProjectDir 'build\outputs\apk')
    )
    foreach ($search in $searchRoots) {
        if (Test-Path $search) {
            $apks += Get-ChildItem $search -Recurse -Filter '*.apk' -ErrorAction SilentlyContinue
        }
    }
    if (-not $apks -or $apks.Count -eq 0) {
        throw '构建完成但没有找到 APK 产物'
    }

    $copied = @()
    $release = $apks | Where-Object { $_.FullName -match '[\\/]release[\\/]' } | Sort-Object LastWriteTime -Descending
    $chosen = if ($release) { $release } else { $apks | Sort-Object LastWriteTime -Descending }
    $index = 0
    foreach ($apk in $chosen) {
        $index++
        $name = if ($apk.Name -match 'player|controller') { $apk.Name } elseif ($index -eq 1) { 'junyao-ktv-tv.apk' } else { $apk.Name }
        $target = Join-Path $DistDir $name
        Copy-Item $apk.FullName $target -Force
        $copied += $target
    }
    return $copied
}

try {
    $root = Get-ProjectRoot
    Set-Location $root
    Write-Host '========================================'
    Write-Host ' 轻羽K歌 - 打包电视可用 APK'
    Write-Host '========================================'
    Write-Host "项目目录: $root"

    $javaHome = Find-JavaHome
    $sdkDir = Find-AndroidSdk
    $env:JAVA_HOME = $javaHome
    $env:ANDROID_HOME = $sdkDir
    $env:ANDROID_SDK_ROOT = $sdkDir
    $env:Path = "$(Join-Path $javaHome 'bin');$env:Path"
    Write-Host "JAVA_HOME=$javaHome"
    Write-Host "ANDROID_HOME=$sdkDir"

    $project = Find-AndroidProject $root
    Write-Host "Android 工程: $project"
    Write-LocalProperties $project $sdkDir
    Ensure-Keystore $project $javaHome
    Ensure-GradleWrapper $project

    $gradlew = Join-Path $project 'gradlew.bat'
    if (-not (Test-Path $gradlew)) { throw "找不到 $gradlew" }

    Write-Host '开始编译 Release APK...'
    Push-Location $project
    try {
        & $gradlew --no-daemon assembleRelease
        if ($LASTEXITCODE -ne 0) { throw "Gradle 打包失败，退出码 $LASTEXITCODE" }
    } finally {
        Pop-Location
    }

    $copied = Copy-BuiltApks $project (Join-Path $root 'dist')
    Write-Host ''
    Write-Host '打包完成。APK 位置：'
    foreach ($path in $copied) {
        Write-Host "  $path"
    }
    Write-Host ''
    Write-Host '把 APK 拷到电视或盒子上安装即可。首次打开请填写服务器地址，例如 http://局域网IP:8083/tv'
    Pause-IfNeeded
    exit 0
} catch {
    Write-Host ''
    Write-Host "打包失败: $($_.Exception.Message)" -ForegroundColor Red
    Pause-IfNeeded
    exit 1
}
