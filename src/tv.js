'use strict';
/**
 * 流媒体电视台：用户自己加频道（m3u/m3u8 导入、手动添加），不内置盗版源。
 * 频道存 Prisma tv_channels 表；播放走 HLS（hls.js / Safari 原生），
 * 可选服务器代理转发 m3u8 解决跨域（带 SSRF 防护：只 http/https、禁内网地址）。
 */
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { cinemaBarHtml, cinemaScript } = require('./cinema');

// 预置公开合法直播流（2026-12-16 curl 实测 m3u8 可取）；其余频道用户自定义添加
const PRESET_CHANNELS = [
  {
    name: 'DW 德国之声（英文）',
    url: 'https://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/index.m3u8',
    group: '新闻',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/6/69/Deutsche_Welle_Logo.svg',
  },
  {
    name: 'Red Bull TV（体育户外）',
    url: 'https://rbmn-live.akamaized.net/hls/live/590964/BoRB-AT/master.m3u8',
    group: '体育',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/9/91/Logo_of_Red_bull.svg',
  },
  {
    name: '测试频道（Big Buck Bunny）',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    group: '测试',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/c/c5/Big_buck_bunny_poster_big.jpg',
  },
];

// 香港影视相关预置（2026-12-16 实测）：RTHK 31/32、HOY TV、凤凰卫视官方流
// 从服务器（华盛顿）取分片均被地区限制拦截（403/404），放进去也播不了，故不放；
// 改放同为香港地面波转播的 CGTN 纪录（港台电视34转播）与 CGTN（港台电视35转播）
// 官方公开流，curl 实测清单 200、分片 206 可取。
const PRESET_CHANNELS_V2 = [
  {
    name: 'CGTN纪录（港台电视34转播）',
    url: 'https://amg00405-rakutentv-cgtndocumentary-rakuten-0ql8j.amagi.tv/master.m3u8',
    group: '香港影视',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/d/d6/CGTN_Documentary_logo.png',
  },
  {
    name: 'CGTN（港台电视35转播）',
    url: 'https://amg00405-rakutentv-cgtn-rakuten-i9tar.amagi.tv/master1080p.m3u8',
    group: '香港影视',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/8/81/CGTN.svg',
  },
];

// 台湾影视预置（2026-12-16 实测）：公视/华视/民视/台视主频官方流多为地区限制或
// 仅 YouTube 直播，无公开可直连 HLS；改放大爱一台（大爱剧场，官方 CDN，
// 清单/分片需带官网 Referer，代理已补，实测 200）与好消息综合台 GOOD TV
// （官方 streamingfast 流，实测清单/分片 200）。
const PRESET_CHANNELS_V3 = [
  {
    name: '大爱一台（大爱剧场）',
    url: 'https://pulltv1.wanfudaluye.com/live/tv1.m3u8',
    group: '台湾影视',
    logo: 'https://upload.wikimedia.org/wikipedia/zh/6/60/DA-AI_HD_logo.svg',
  },
  {
    name: 'GOOD TV 好消息综合台',
    url: 'https://live.streamingfast.net/osmflivech1.m3u8',
    group: '台湾影视',
    logo: 'https://upload.wikimedia.org/wikipedia/en/e/ea/Good_tv_logo.png',
  },
];

// 湖南卫视预置（2026-12-16 实测）：芒果TV 官方 CDN 清单+分片 200（4K HEVC），
// 用户实测顺畅。
// 央视 CCTV-1/6/8 预置已撤下（2026-12-16）：内地版官方 CDN（阿里/腾讯云）
// 对海外服务器代理有地区限制，用户手机直连在其网络下也不可达，代理/直连
// 都播不了白屏，故不再预置，已入库的预置行由 preset_v6_remove_cctv 一次性
// 删除（只删名称+地址与预置完全一致的行，自定义频道不动）。其他版本逐个
// 实测亦不可用：央视网/央视频主站流海外 403，百度/腾讯 H5 版 403，
// CGTN 西班牙语官方流 404/空回复。
const REMOVED_CCTV_PRESETS = [
  ['CCTV-1 综合高清', 'https://ldncctvwbcdali.v.myalicdn.com/ldncctvwbcd/cdrmldcctv1_1td.m3u8'],
  ['CCTV-1 综合高清', 'https://ldncctvwbcdali.v.myalicdn.com/ldncctvwbcd/cdrmldcctv1_1/index.m3u8'],
  ['CCTV-6 电影高清', 'https://ldocctvwbcdtxy.liveplay.myqcloud.com/ldocctvwbcd/cdrmldcctv6_1_td.m3u8'],
  ['CCTV-6 电影高清', 'https://ldocctvwbcdtxy.liveplay.myqcloud.com/ldocctvwbcd/cdrmldcctv6_1/index.m3u8'],
  ['CCTV-8 电视剧高清', 'https://ldocctvwbcdtxy.liveplay.myqcloud.com/ldocctvwbcd/cdrmldcctv8_1_td.m3u8'],
  ['CCTV-8 电视剧高清', 'https://ldocctvwbcdtxy.liveplay.myqcloud.com/ldocctvwbcd/cdrmldcctv8_1/index.m3u8'],
];
const PRESET_CHANNELS_V4 = [
  {
    name: '湖南卫视高清',
    url: 'https://hlsal-ldvt.qing.mgtv.com/nn_live/nn_x64/dWlwPTEyNy4wLjAuMSZ1aWQ9cWluZy1jbXMmbm5fdGltZXpvbmU9OCZjZG5leF9pZD1hbF9obHNfbGR2dCZ1dWlkPTliODY4NmU5ZTM2YzYwMmMmZT02OTE0NjA0JnY9MSZpZD1ITldTWkdTVCZzPTcwN2RiYTc2YzJjNmJmMTQ4MmUyZGYzOWU2NWM3YWFi/HNWSZGST.m3u8',
    group: '卫视',
    logo: 'https://upload.wikimedia.org/wikipedia/zh/1/15/HNSTV_logo.png',
  },
];

// 其他卫视 HD 预置（2026-12-16 实测清单+分片 200/206）：浙江卫视浙江广电
// 官方 CDN 1080p H.264+AAC；河北卫视河北广电官方 CDN，原 live101 单档
// 4K 约 7.2Mbps；实测官方只有 4K(live101)/720p/480p/360p，
// 无 1080p 单档（live101_1080p 等命名均 404）。用户不要 720p，
// 恢复 4K 直连 + 加大缓冲防卡音，已入库旧行由
// preset_v9_hebei_4k 一次性换回，收藏保留。
// 东方卫视百视通源清单取回不稳定、广东/深圳/黑龙江官方源 403/404/超时，
// 均不放，避免白屏频道。
const PRESET_CHANNELS_V5 = [
  {
    name: '浙江卫视高清',
    url: 'https://ali-m-l.cztv.com/channels/lantian/channel001/1080p.m3u8',
    group: '卫视',
    logo: 'https://upload.wikimedia.org/wikipedia/en/6/65/Zhejiang_Television.png',
  },
  {
    name: '河北卫视高清',
    url: 'https://event.pull.hebtv.com/live/live101.m3u8',
    group: '卫视',
    logo: 'https://upload.wikimedia.org/wikipedia/en/4/4d/HebeiTV.png',
  },
];

// 美国/法国/英国/新加坡/日本预置（2026-12-16 实测清单+分片 200/206，HD 优先）：
// 美国 Bloomberg TV 官方 manifest 720p（ABC/NASA/PBS/CBS 官方流 403/404 不放）；
// 法国 France 24 英文版授权 FAST 流 1080p（live.france24.com 本机连不上、
// Arte 403，不放）；英国 BBC News 国际版官方 Akamai 720p（Sky News 源超时不放）；
// 新加坡 CNA 主频道 Mediacorp CDN 1080p + CNA Originals 授权 FAST 1080p；
// 日本 NHK World 官方 720p。分组按国家。
const PRESET_CHANNELS_V6 = [
  {
    name: 'Bloomberg TV（美国）',
    url: 'https://www.bloomberg.com/media-manifest/streams/us.m3u8',
    group: '美国',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/5/5d/New_Bloomberg_Logo.svg',
  },
  {
    name: 'France 24（法国·英文）',
    url: 'https://amg00106-france24-amg00106c1-plex-us-6491.playouts.now.amagi.tv/playlist.m3u8',
    group: '法国',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/c/c1/France_24_logo_%282013%29.svg',
  },
  {
    name: 'BBC News（英国）',
    url: 'https://vs-hls-push-ww-live.akamaized.net/x=4/i=urn:bbc:pips:service:bbc_news_channel_hd/iptv_hd_abr_v1.m3u8',
    group: '英国',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/a/a2/BBC_News_2022_%28Alt%29.svg',
  },
  {
    name: 'CNA（新加坡）',
    url: 'https://d2e1asnsl7br7b.cloudfront.net/7782e205e72f43aeb4a48ec97f66ebbe/index.m3u8',
    group: '新加坡',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/8/83/CNA_new_logo.svg',
  },
  {
    name: 'CNA Originals（新加坡纪录）',
    url: 'https://amg01082-cna-amg01082c1-rlaxx-us-11304.playouts.now.amagi.tv/playlist.m3u8',
    group: '新加坡',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/8/83/CNA_new_logo.svg',
  },
  {
    name: 'NHK World（日本·英文）',
    url: 'https://masterpl.hls.nhkworld.jp/hls/w/live/master.m3u8',
    group: '日本',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/7/7b/NHK_World.svg',
  },
];

// 全球电影 HD 预置（2026-12-16 实测清单+分片 200/206，HD 优先）：
// Lionsgate MovieSphere 授权 FAST 三个地区版均 1080p；
// Runtime Español（Runtime 官方 Ottera 流）720p；
// FilmRise Binge Watch France（Rakuten TV 法国授权 FAST）720p。
// FilmRise Free Movies/Action Hollywood/Rakuten EU 等源本机连不上，不放。
const PRESET_CHANNELS_V7 = [
  {
    name: 'MovieSphere 电影（美国·1080p）',
    url: 'https://amg00353-lionsgatestudio-moviesphere-xumo-zh5u0.amagi.tv/playlist.m3u8',
    group: '全球电影',
    logo: 'https://lionsgatechannels.com/assets/img/home/moviesphere-large-logo.png',
  },
  {
    name: 'MovieSphere 电影（澳洲·1080p）',
    url: 'https://amg00353-lionsgatefilmsi-moviesphereaus-samsungau-7qzhf.amagi.tv/playlist/amg00353-lionsgatefilmsi-moviesphereaus-samsungau/playlist.m3u8',
    group: '全球电影',
    logo: 'https://lionsgatechannels.com/assets/img/home/moviesphere-large-logo.png',
  },
  {
    name: 'MovieSphere 电影（巴西·1080p）',
    url: 'https://cdn-uw2-prod.tsv2.amagi.tv/linear/amg00353-lionsgatestudio-moviespherebrazil-runtimelatam/playlist.m3u8',
    group: '全球电影',
    logo: 'https://lionsgatechannels.com/assets/img/home/moviesphere-large-logo.png',
  },
  {
    name: 'Runtime 电影（西班牙语·720p）',
    url: 'https://run-rt-uh-roku.otteravision.com/run/rt_uh/rt_uh.m3u8',
    group: '全球电影',
    logo: 'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/13/63/db/1363db7d-e592-1c47-d52e-101a9d40dad5/AppIcon-0-0-1x_U007emarketing-0-8-0-85-220.png/512x512bb.jpg',
  },
  {
    name: 'FilmRise 电影（法国·720p）',
    url: 'https://d39g1vxj2ef6in.cloudfront.net/v1/master/3fec3e5cac39a52b2132f9c66c83dae043dc17d4/prod-rakuten-stitched/master.m3u8?ads.xumo_channelId=88883021',
    group: '全球电影',
    logo: 'https://upload.wikimedia.org/wikipedia/commons/4/46/Filmrise.svg',
  },
];

// 音乐频道预置（2026-12-19 实测清单 200+分片，HD 优先，用户要求音乐频道单独成组）：
// Vevo/Trace/Stingray 官方授权 FAST 流，均 1080p。Clubbing TV France 504、
// Vevo Country 超时，不放。
const PRESET_CHANNELS_V8 = [
  { name: 'Vevo 2K 音乐（1080p）', url: 'https://d3150hggbcolbo.cloudfront.net/Vevo_2K.m3u8', group: '音乐频道', logo: 'https://upload.wikimedia.org/wikipedia/commons/8/87/Vevo_logo.svg' },
  { name: "Vevo '90s 音乐（1080p）", url: 'https://d29u7uq3k6xqk0.cloudfront.net/Vevo_90s.m3u8', group: '音乐频道', logo: 'https://upload.wikimedia.org/wikipedia/commons/8/87/Vevo_logo.svg' },
  { name: 'Trace Urban 音乐（1080p）', url: 'https://lightning-traceurban-samsungau.amagi.tv/playlist.m3u8', group: '音乐频道', logo: 'https://upload.wikimedia.org/wikipedia/commons/9/9a/Traceurban2022.png' },
  { name: 'Qello 演唱会 Stingray（1080p）', url: 'https://lotus.stingray.com/manifest/qello-qello001-montreal/samsungtvplus/master.m3u8', group: '音乐频道', logo: 'https://qello.com/static/images/logos/logo-qello-horizontal.svg' },
  { name: 'Stingray Hit List 流行（1080p）', url: 'https://lotus.stingray.com/manifest/ose-107ads-montreal/samsungtvplus/master.m3u8', group: '音乐频道', logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray Today's K-Pop（1080p）", url: 'https://lotus.stingray.com/manifest/ose-317ads-montreal/samsungtvplus/master.m3u8', group: '音乐频道', logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: 'Stingray Classica 古典（1080p）', url: 'https://lotus.stingray.com/manifest/classica-cla008-montreal/samsungtvplus/master.m3u8', group: '音乐频道', logo: 'https://www.stingray.com/wp-content/uploads/2024/01/stingray_classica.svg' },
  { name: 'Stingray DJAZZ 爵士（1080p）', url: 'https://lotus.stingray.com/manifest/djazz-djaads-montreal/samsungtvplus/master.m3u8', group: '音乐频道', logo: 'https://www.stingray.com/wp-content/uploads/2024/01/stingray_djazz.svg' },
];

// 全球扩充预置（2026-12-19 用户要求至少新增 60 个，实测新增 66 个）：
// 只收官方/授权公开流（电视台官方 CDN、CGTN+/大爱/新唐人/美国之音中文、
// Amagi/Wurl/Roku/Rakuten 等官方 FAST、Stingray/Vevo 音乐），逐个实测
// 清单 200+子清单+分片可取；华语优先、HD 优先（仅 720 的官方源标注 720p），
// 其次电影、音乐，再新闻/纪录/体育/儿童。候选 270 个实测 225 通，精选 66。
const PRESET_CHANNELS_V9 = [
  { name: "CGTN Global Biz 全球财经（1080p）", url: "https://fastlive.cctvplus.com/out/v1/2b3d8a0c805d437f9dc85b764c2ac599/index.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/commons/8/81/CGTN.svg' },
  { name: "China Travel 中国旅游（1080p）", url: "https://fastlive.cctvplus.com/out/v1/ca6f9297b7314a63959435028af287fc/index.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/commons/8/81/CGTN.svg' },
  { name: "Discovering China 发现中国（1080p）", url: "https://fastlive.cctvplus.com/out/v1/8442c3bfd4c64a3984389328f6087879/index.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/commons/8/81/CGTN.svg' },
  { name: "Close-Up China 近观中国（1080p）", url: "https://fastlive.cctvplus.com/out/v1/8b4721e0e55f41c0b6dc1f62a79f4a2d/index.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/commons/8/81/CGTN.svg' },
  { name: "浙江国际频道（1080p）", url: "https://ali-m-l.cztv.com/channels/lantian/channel10/1080p.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/6/66/ZTV_logo.png' },
  { name: "广州电视台综合（高清）", url: "https://tencentplaybusiness.gztv.com/live/zonghes.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/e/e0/Guangzhou_Television_Logo.png' },
  { name: "广东电视台美洲台（高清）", url: "https://h5cul1yar48um3t.wcetv.com/hls/gdtv.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/b/b6/GRT_GBA_TV.jpg' },
  { name: "哈尔滨影视频道（高清）", url: "https://stream.hrbtv.net/yspd/playlist.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/1/1f/HRBTV_Logo.gif' },
  { name: "哈尔滨新闻综合（高清）", url: "https://stream.hrbtv.net/xwzh/playlist.m3u8?_upt=ef41dd531755913594", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/1/1f/HRBTV_Logo.gif' },
  { name: "兰州新闻综合（高清）", url: "https://liveplus.lzr.com.cn/xwzh/HD/live.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/0/04/Logo_Lanzhou_TV_Gansu_China.png' },
  { name: "兰州文化旅游（高清）", url: "https://liveplus.lzr.com.cn/wlpd/HD/live.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/0/04/Logo_Lanzhou_TV_Gansu_China.png' },
  { name: "宜昌三峡综合（高清）", url: "https://liveplay.ycrmt.cn/sxgd/zhpd.m3u8", group: "华语频道", logo: '' },
  { name: "宜昌三峡旅游生活（高清）", url: "https://liveplay.ycrmt.cn/sxgd/lysh.m3u8", group: "华语频道", logo: '' },
  { name: "台湾原住民族电视台（720p）", url: "https://streamipcfapp.akamaized.net/live/_definst_/live_720/key_b1500.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/0/04/Indigenous_Peoples_Cultural_Foundation_logo.svg' },
  { name: "新唐人电视台（1080p）", url: "https://ntd02.akamaized.net/HD-NY/index.m3u8", group: "华语频道", logo: 'https://www.ntdtv.com/assets/themes/ntd/images/logo/logo_ntd.png' },
  { name: "美国之音中文电视（1080p）", url: "https://voa-ingest.akamaized.net/hls/live/2033878/tvmc08/playlist.m3u8", group: "华语频道", logo: 'https://www.voachinese.com/Content/responsive/VOA/zh-CN/img/logo.svg?cb=325' },
  { name: "大爱电视台 HD（高清）", url: "https://pull.daaiplus.com/live-DAAIPLUS/live-DAAIPLUS_HD.m3u8", group: "华语频道", logo: 'https://upload.wikimedia.org/wikipedia/zh/6/60/DA-AI_HD_logo.svg' },
  { name: "TV BRICS 中文（1080p）", url: "https://chibrics.mediacdn.ru/cdn/brics/chinese/playlist.m3u8", group: "华语频道", logo: 'https://tvbrics.com/upload/resize_cache/dev2fun_opengraph/9f7/300_300_1/lzomcp9x09v8vde3da0axd4tz0wtp1fl.png' },
  { name: "MovieSphere 电影（英国·1080p）", url: "https://moviesphereuk-samsunguk.amagi.tv/playlist.m3u8", group: "全球电影", logo: 'https://lionsgatechannels.com/assets/img/home/moviesphere-large-logo.png' },
  { name: "GREAT! movies 电影（1080p）", url: "https://amg01753-narrativeuk-amg01753c3-lg-gb-1833.playouts.now.amagi.tv/playlist/amg01753-narrativeuk-greatmovies-lggb/playlist.m3u8", group: "全球电影", logo: 'https://upload.wikimedia.org/wikipedia/commons/4/40/Great_Movies_2025.png' },
  { name: "GREAT! romance 爱情电影（1080p）", url: "https://amg01753-narrativeuk-amg01753c2-lg-gb-1832.playouts.now.amagi.tv/playlist/amg01753-narrativeuk-greatchristmas-lggb/playlist.m3u8", group: "全球电影", logo: 'https://upload.wikimedia.org/wikipedia/commons/6/60/Great_Romance2025.png' },
  { name: "Maverick Black Cinema 电影（1080p）", url: "https://maverick-maverick-black-cinema-3-us.roku.wurl.tv/playlist.m3u8", group: "全球电影", logo: 'https://www.maverickentertainment.cc/images/logo-2019.png' },
  { name: "MyTime 电影（英国·1080p）", url: "https://appletree-mytimeuk-rakuten.amagi.tv/playlist.m3u8", group: "全球电影", logo: 'https://mytimemovienetwork.com/wp-content/uploads/2020/09/logo.png' },
  { name: "MyTime 电影（西班牙·1080p）", url: "https://appletree-mytimespain-rakuten.amagi.tv/playlist.m3u8", group: "全球电影", logo: 'https://mytimemovienetwork.com/wp-content/uploads/2020/09/logo.png' },
  { name: "MyTime 电影（澳洲·1080p）", url: "https://appletree-mytimeau-samsung.amagi.tv/playlist.m3u8", group: "全球电影", logo: 'https://mytimemovienetwork.com/wp-content/uploads/2020/09/logo.png' },
  { name: "Popcorn Central 电影（1080p）", url: "https://oly-ftvpc.otteravision.com/oly/ftvpc/ftvpc.m3u8", group: "全球电影", logo: 'https://popcorncentraltv.com/wp-content/themes/freetvapp/img/logo.png' },
  { name: "AMC Thrillers 惊悚电影（1080p）", url: "https://amc-rushbyamc-1-us.vizio.wurl.tv/playlist.m3u8", group: "全球电影", logo: 'https://upload.wikimedia.org/wikipedia/commons/3/34/AMC_logo_2019.svg' },
  { name: "Scares by Shudder 恐怖电影（1080p）", url: "https://aka-live1050.delivery.roku.com/bf4fff9b-e81f-4dcb-baaf-71b75e091599/t2-origin/out/v1/live.m3u8", group: "全球电影", logo: 'https://upload.wikimedia.org/wikipedia/commons/5/51/Shudder_2017.svg' },
  { name: "ScreamIN 恐怖电影（1080p）", url: "https://rakutenaa-zylo-screamin-rakuten-p11ej.amagi.tv/playlist/rakutenAA-zylo-screamin-rakuten/playlist.m3u8", group: "全球电影", logo: 'https://static.wixstatic.com/media/6ba705_7aaafdef307149ee8290018a1a80aa96~mv2.png' },
  { name: "Sony One 动作电影（1080p）", url: "https://5098a8b860504a3690fd2e7c0a18d68f.mediatailor.us-west-2.amazonaws.com/v1/master/ba62fe743df0fe93366eba3a257d792884136c7f/LINEAR-817-FR-SONYONEHITSACTION-LG_FR/playlist.m3u8", group: "全球电影", logo: 'https://upload.wikimedia.org/wikipedia/commons/c/ca/Sony_logo.svg' },
  { name: "Cine Western 西部电影（1080p）", url: "https://amg00711-zylo-amg00711c8-rakuten-uk-2686.playouts.now.amagi.tv/playlist/amg00711-zylofast-cinewestern-rakutenuk/playlist.m3u8", group: "全球电影", logo: 'https://static.wixstatic.com/media/6ba705_157c0663b69041e0a7c5b543e83f53e0~mv2.png' },
  { name: "Hallmark Movies 电影（720p）", url: "https://dbrb49pjoymg4.cloudfront.net/v1/master/3fec3e5cac39a52b2132f9c66c83dae043dc17d4/prod_default_xumo-ams-aws/master.m3u8?ads.xumo_channelId=99991709", group: "全球电影", logo: 'https://upload.wikimedia.org/wikipedia/commons/4/43/Hallmark_movies_mysteries.png' },
  { name: "Stingray 电影音乐 CMusic（1080p）", url: "https://lotus.stingray.com/manifest/cmusic-cme004-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2024/01/stingray_cmusic.svg' },
  { name: "Stingray 经典摇滚（1080p）", url: "https://lotus.stingray.com/manifest/ose-101ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 轻松聆听（1080p）", url: "https://lotus.stingray.com/manifest/ose-137ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 80年代金曲（1080p）", url: "https://lotus.stingray.com/manifest/ose-128ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 70年代金曲（1080p）", url: "https://lotus.stingray.com/manifest/ose-115ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 热门乡村（1080p）", url: "https://lotus.stingray.com/manifest/ose-108ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 怀旧点唱机（1080p）", url: "https://lotus.stingray.com/manifest/ose-021ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 90年代金曲（1080p）", url: "https://lotus.stingray.com/manifest/ose-142ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 另类摇滚（1080p）", url: "https://lotus.stingray.com/manifest/ose-102ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 轻爵士（1080p）", url: "https://lotus.stingray.com/manifest/ose-140ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 灵魂乐（1080p）", url: "https://lotus.stingray.com/manifest/ose-134ads-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Stingray 卡拉OK（720p）", url: "https://lotus.stingray.com/manifest/karaoke-kar000-montreal/samsungtvplus/master.m3u8", group: "音乐频道", logo: 'https://www.stingray.com/wp-content/uploads/2023/10/stingray-music_vert_white_box.svg' },
  { name: "Now 80s 音乐（1080p）", url: "https://lightningnow80-samsungau.amagi.tv/playlist.m3u8", group: "音乐频道", logo: 'https://upload.wikimedia.org/wikipedia/en/0/0d/NOW_80s_logo.png' },
  { name: "Now 90s00s 音乐（1080p）", url: "https://amg01076-amg01076c19-rakuten-gb-8653.playouts.now.amagi.tv/playlist/amg01076-lightning-now90s00s-rakutengb/playlist.m3u8", group: "音乐频道", logo: 'https://upload.wikimedia.org/wikipedia/commons/d/de/Now-90s-00s.png' },
  { name: "Vevo Pop 流行音乐（1080p）", url: "https://amg00056-amg00056c9-rakuten-fr-3243.playouts.now.amagi.tv/playlist/amg00056-vevotvfast-vevopopfr-rakutenfr/playlist.m3u8", group: "音乐频道", logo: 'https://upload.wikimedia.org/wikipedia/commons/8/87/Vevo_logo.svg' },
  { name: "Qwest TV 爵士音乐（1080p）", url: "https://samsungau-qwestjazz-samsungtv-zw2jc.amagi.tv/playlist/samsungau-qwestjazz-samsungtv/playlist.m3u8", group: "音乐频道", logo: 'https://assets-secure.applicaster.com/zapp/assets/app_family/6456/281039290181/LogoGo.svg' },
  { name: "NBC News NOW 新闻（1080p）", url: "https://d1si3n1st4nkgb.cloudfront.net/10502/88896001/hls/master.m3u8?ads.xumo_channelId=88896001", group: "新闻", logo: 'https://upload.wikimedia.org/wikipedia/commons/7/77/NBC_News_Now_2023_%28Alt%29.svg' },
  { name: "LiveNOW from FOX 新闻（1080p）", url: "https://aka-live1050.delivery.roku.com/eaf7d889-16e0-4c14-a299-a2932df9f467/t2-origin/out/v1/live.m3u8", group: "新闻", logo: 'https://upload.wikimedia.org/wikipedia/commons/1/1c/LiveNow_from_Fox_logo_%28horizontal%29.svg' },
  { name: "Reuters TV 路透新闻（1080p）", url: "https://amg00453-reuters-amg00453c1-rakuten-uk-2110.playouts.now.amagi.tv/playlist/amg00453-reuters-reuters-rakutenuk/playlist.m3u8", group: "新闻", logo: 'https://upload.wikimedia.org/wikipedia/commons/9/9e/Reuters_logo_2024.svg' },
  { name: "GB News 英国新闻（1080p）", url: "https://amg01076-lightningintern-gbnewsau-samsungau-et7fz.amagi.tv/playlist/amg01076-lightningintern-gbnewsau-samsungau/playlist.m3u8", group: "新闻", logo: 'https://upload.wikimedia.org/wikipedia/en/3/35/GB_News_Logo.svg' },
  { name: "CBC News 加拿大新闻（1080p）", url: "https://aka-live1050.delivery.roku.com/0c24a9ef-e9c3-485c-bf68-3f1ae5ef3e85/t2-origin/out/v1/live.m3u8", group: "新闻", logo: 'https://upload.wikimedia.org/wikipedia/commons/c/c6/CBC_News_2020.svg' },
  { name: "Scripps News 新闻（720p）", url: "https://aka-live1050.delivery.roku.com/a48b72c9-5755-4ede-9dac-9e51e4ca5cc8/t2-origin/out/v1/live.m3u8", group: "新闻", logo: 'https://upload.wikimedia.org/wikipedia/en/a/a0/Scripps_News_logo.svg' },
  { name: "BBC Earth 地球纪录（1080p）", url: "https://amg00793-amg00793c6-vizio-us-2670.playouts.now.amagi.tv/playlist/amg00793-bbcstudios-bbcearthaall-vizious/playlist.m3u8", group: "纪录", logo: 'https://upload.wikimedia.org/wikipedia/commons/7/7e/BBC_Earth_2023.svg' },
  { name: "Documentary+ 纪录片（1080p）", url: "https://ef79b15c8c7c46c7a9de9d33001dbd07.mediatailor.us-west-2.amazonaws.com/v1/master/ba62fe743df0fe93366eba3a257d792884136c7f/LINEAR-859-DOCUMENTARYPLUS-DOCUMENTARYPLUS/mt/documentaryplus/859/hls/master/playlist.m3u8", group: "纪录", logo: 'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/82/0e/4f/820e4f3a-1ca3-75ce-d418-fac41724a843/AppIcon-0-0-1x_U007emarketing-0-8-0-85-220.png/512x512bb.jpg' },
  { name: "MagellanTV 纪录（1080p）", url: "https://amg00376-magellan-amg00376c5-samsung-au-1708.playouts.now.amagi.tv/playlist/amg00376-magellantv-magellantvnowww-samsungau/playlist.m3u8", group: "纪录", logo: 'https://magellantv-test-cloudfront.s3.amazonaws.com/images/onboarding/logo-magellan-medium-dark.svg' },
  { name: "Love The Planet 自然纪录（1080p）", url: "https://amg01821-lovetvchannels-lovetheplanetuksamsung-samsunguk-apopw.amagi.tv/playlist/amg01821-lovetvchannels-lovetheplanetuksamsung-samsunguk/playlist.m3u8", group: "纪录", logo: '' },
  { name: "History Hit 历史纪录（1080p）", url: "https://lds-timeline-rakuten.amagi.tv/playlist.m3u8", group: "纪录", logo: 'https://www.historyhit.com/app/uploads/2020/09/Logo_Dark-e1624377321159.png?x82519' },
  { name: "beIN SPORTS XTRA 体育（1080p）", url: "https://bein-xtra-bein.amagi.tv/playlist.m3u8", group: "体育", logo: 'https://upload.wikimedia.org/wikipedia/commons/d/d4/BeIN_Sports_logo_%28horizontal_version%29.svg' },
  { name: "Tennis Channel 网球（1080p）", url: "https://cdn-ue1-prod.tsv2.amagi.tv/linear/amg01444-tennischannelth-tennischannelnl-samsungnl/playlist.m3u8", group: "体育", logo: 'https://www.tennischannel.com/og/tennis-channel.png' },
  { name: "NBC Sports NOW 体育（1080p）", url: "https://d4whmvwm0rdvi.cloudfront.net/10007/99993008/hls/master.m3u8?ads.xumo_channelId=99993008", group: "体育", logo: 'https://nbc-sports-production-nbc-sports.s3.us-east-1.amazonaws.com/brightspot/59/58/d49cf9c14d06b6a728e677333ba6/nbcsportsnow-color-k-text-logo-425x300-1-2.png' },
  { name: "FUEL TV 极限运动（1080p）", url: "https://amg01074-fueltv-fueltvemeaen-rakuten-b6j62.amagi.tv/hls/amagi_hls_data_rakutenAA-fueltvemeaen/CDN/master.m3u8", group: "体育", logo: 'https://upload.wikimedia.org/wikipedia/commons/6/6a/Fuel_TV.svg' },
  { name: "Kartoon Channel 儿童卡通（1080p）", url: "https://lightning-fnf-samsungaus.amagi.tv/playlist.m3u8", group: "儿童", logo: 'https://www.kartoonchannel.com/themes/custom/gnb/kartoon_channel/logo.png' },
  { name: "Moonbug Kids 儿童（1080p）", url: "https://moonbug-rokuus.amagi.tv/playlist.m3u8", group: "儿童", logo: 'https://upload.wikimedia.org/wikipedia/commons/7/73/Moonbug_Kids.svg' },
  { name: "憨豆先生动画（1080p）", url: "https://amg00627-amg00627c23-samsung-au-4110.playouts.now.amagi.tv/playlist.m3u8", group: "儿童", logo: 'https://static.wixstatic.com/media/f272e7_4fbf5eb385de43608b173bce2d40e520~mv2.png' },
];

// 央视官方 CDN 预置（2026-12-19 手机直连复测加回）：阿里/腾讯云官方分发
// （myalicdn/myqcloud），清单+最高档子清单+分片实测 200/206，带 CORS 头
// （阿里 *、腾讯回显 Origin），手机直连可播（preferDirect 已含两域名）。
// HD 优先逐台选最高档：1/2/4/7/9/10/11/12/13/14/15/17/4K 为 1080p，
// 3/6/8 官方最高只有 720p 已标注。CCTV-5/5+/16 主清单在但子清单 404
// （体育/奥林匹克版权限制），不放，避免白屏。
const CCTV_LOGO = 'https://upload.wikimedia.org/wikipedia/commons/d/d3/CCTVNewLogo.svg';
const PRESET_CHANNELS_V10 = [
  { name: 'CCTV-1 综合（1080p）', url: 'https://ldncctvwbcdali.v.myalicdn.com/ldncctvwbcd/cdrmldcctv1_1/index.m3u8', group: '华语频道', logo: 'https://upload.wikimedia.org/wikipedia/commons/f/f6/CCTV-1_Logo.svg' },
  { name: 'CCTV-2 财经（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv2_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-3 综艺（720p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv3_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-4 中文国际（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv4_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-6 电影（720p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv6_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-7 国防军事（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv7_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-8 电视剧（720p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv8_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-9 纪录（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv9_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-10 科教（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv10_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-11 戏曲（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv11_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-12 社会与法（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv12_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-13 新闻（1080p）', url: 'https://ldncctvwbcdali.v.myalicdn.com/ldncctvwbcd/cdrmldcctv13_1/index.m3u8', group: '华语频道', logo: 'https://upload.wikimedia.org/wikipedia/commons/0/06/CCTV-13_Logo.svg' },
  { name: 'CCTV-14 少儿（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv14_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-15 音乐（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv15_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-17 农业农村（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv17_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
  { name: 'CCTV-4K 超高清（1080p）', url: 'https://ldocctvwbcdali.v.myalicdn.com/ldocctvwbcd/cdrmldcctv4k_1/index.m3u8', group: '华语频道', logo: CCTV_LOGO },
];

// 欧洲国家预置（2027-01-02 用户要求新增，逐个实测清单+子清单+分片200/206）：
// 27台/15国，1080p为主、720p标注；只收公共台/国际台官方或授权CDN公开流，
// geo-blocked/403/低清/来路不明IP源不放。DR1/LRT Lituanica清单标geo但实测通，
// 手机网络若白屏按规则撤下。分组「欧洲国家」。
const PRESET_CHANNELS_V11 = [
  { name: "Das Erste 德国一台（1080p）", url: "https://daserste-live.ard-mcdn.de/daserste/live/hls/int/master.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d1/ARD_Dachmarke_2014.svg/960px-ARD_Dachmarke_2014.svg.png" },
  { name: "KiKA 德国儿童台（1080p）", url: "https://kikahls.akamaized.net/hls/live/2022690/livetvkika_ww/master.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/vZdNp5S.png" },
  { name: "tagesschau24 德国新闻（720p）", url: "https://tagesschau.akamaized.net/hls/live/2020115/tagesschau/tagesschau_1/master.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/LH0Gctv.png" },
  { name: "BFM TV 法国新闻（1080p）", url: "https://n-5-2.eu.cdn-redge.media/livehls/oeu/mt/live/bfm_tv/live.livx/playlist.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/YJCcczD.png" },
  { name: "Euronews 欧洲新闻法语（720p）", url: "https://2f6c5bf4.wurl.com/master/f36d25e7e52f1ba8d7e56eb859c636563214f541/UmxheHhUVi1ldV9FdXJvbmV3c0ZyYW5jYWlzX0hMUw/playlist.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/8t9mdg9.png" },
  { name: "TV5Monde 法国国际（720p）", url: "https://n-5-2.eu.cdn-redge.media/livehls/oeu/mt/live/tv5_monde_fbs/live.livx/playlist.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/WmRbudc.png" },
  { name: "24 Horas 西班牙新闻（720p）", url: "https://rtvelivestream.rtve.es/rtvesec/24h/24h_main_dvr.m3u8", group: '欧洲国家', logo: "https://i.ibb.co/21sXZ3GT/24h.png" },
  { name: "Rai 1 意大利一台（1080p）", url: "https://r.eu.cdn-redge.media/livehls/oeu/mt/live/rai_uno/live.livx/playlist.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/f/fa/Rai_1_-_Logo_2016.svg/960px-Rai_1_-_Logo_2016.svg.png" },
  { name: "Rai News 24 意大利新闻（1080p）", url: "https://d3k8wzt41aflvx.cloudfront.net/RAINEWS24/Live.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/n2u57y3.png" },
  { name: "RTS 1 瑞士法语台（720p）", url: "https://r.eu.cdn-redge.media/livehls/oeu/mt/live/rts_un/live.livx/playlist.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/OP5lHv9.png" },
  { name: "SRF info 瑞士德语新闻（720p）", url: "https://r.eu.cdn-redge.media/livehls/oeu/mt/live/srf_info/live.livx/playlist.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d9/Logo_SRF_info.svg/960px-Logo_SRF_info.svg.png" },
  { name: "ORF 1 奥地利一台（720p）", url: "https://test02.mdn.ors.at/orf/orf1/qxa/manifest.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/b/b2/ORF_1_2019.svg/960px-ORF_1_2019.svg.png" },
  { name: "ORF Sport+ 奥地利体育（720p）", url: "https://test02.mdn.ors.at/orf/orfs/qxa/manifest.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/de/ORF_Sport%2B.svg/960px-ORF_Sport%2B.svg.png" },
  { name: "TVR 1 罗马尼亚一台（1080p）", url: "https://tvr-1.lg.mncdn.com/tvr1/smil:tvr1.smil/playlist.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/CcUX1gB.png" },
  { name: "TVR Info 罗马尼亚新闻（1080p）", url: "https://tvr-info.lg.mncdn.com/tvrinfo/smil:tvrinfo.smil/playlist.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/7oE7ThR.png" },
  { name: "TVR International 罗马尼亚国际（1080p）", url: "https://tvr-international.lg.mncdn.com/tvrinternational/smil:tvrinternational.smil/playlist.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/w28wcHs.png" },
  { name: "ERT News 希腊新闻（1080p）", url: "https://ert-ucdn.broadpeak-aas.com/bpk-tv/ERTNews/default/index.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/HXbsPfB.png" },
  { name: "ERT Cosmos 希腊国际（1080p）", url: "https://ert-ucdn.broadpeak-aas.com/bpk-tv/ERTCosmos/default/index.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/b/b7/ERT_Cosmos_Logo_2026.svg/960px-ERT_Cosmos_Logo_2026.svg.png" },
  { name: "RTS Svet 塞尔维亚国际（720p）", url: "https://webtvstream.bhtelecom.ba/rts_svet.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/LjunOdy.png" },
  { name: "ETV 爱沙尼亚一台（720p）", url: "https://sb.err.ee/live/etv.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/5URjPgG.png" },
  { name: "LTV1 拉脱维亚一台（1080p）", url: "https://lsm.eu.cdns-redge.media/livehls/o2/lsm-live/live/ltv1_pasaule/live.livx/playlist.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/4/4a/LTV1_%282022%29.svg/960px-LTV1_%282022%29.svg.png" },
  { name: "LTV7 拉脱维亚七台（1080p）", url: "https://lsm.eu.cdns-redge.media/livehls/o2/lsm-live/live/ltv7_pasaule/live.livx/playlist.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/f/f2/LTV7_Logo_2021.svg/960px-LTV7_Logo_2021.svg.png" },
  { name: "LRT Lituanica 立陶宛国际（1080p）", url: "https://stream-live.lrt.lt/lituanica/master.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d2/LRT_Lituanica_Logo_2022.svg/960px-LRT_Lituanica_Logo_2022.svg.png" },
  { name: "DR1 丹麦一台（1080p）", url: "https://drlivedr1hls.akamaized.net/hls/live/2113625/drlivedr1/master.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/OETzsOI.png" },
  { name: "Yle TV1 芬兰一台（1080p）", url: "https://yletvworld.akamaized.net/hls/live/622540/yletv1w/index.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/6yXZwUL.png" },
  { name: "Yle TV2 芬兰二台（1080p）", url: "https://yletvworld.akamaized.net/hls/live/622541/yletv2w/index.m3u8", group: '欧洲国家', logo: "https://i.imgur.com/4xkc6PL.png" },
  { name: "RÚV 冰岛一台（720p）", url: "https://ruv-web-live.akamaized.net/streymi/ruverl/ruverl.m3u8", group: '欧洲国家', logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/1/11/R%C3%9AV_ohf_2019_logo.svg/960px-R%C3%9AV_ohf_2019_logo.svg.png" },
];

// 美国/加拿大/墨西哥预置（2027-01-02 用户要求三国家都增加，逐个实测清单+分片）：
// 美国36台+加拿大9台+墨西哥9台，1080p为主720p标注；官方/授权FAST公开流，
// 来路不明IP源、付费台盗源不放。分组按国家。
const PRESET_CHANNELS_V12 = [
  { name: "ABC News Live 美国新闻（1080p）", url: "https://abcnews-livestreams.akamaized.net/out/v1/42a9b78d0a1f4b6599bbdfb1ae512bc4/abcn-live-01-cmaf-manifest/abcn-live-01-index.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/6/63/ABC_News_Live_logo_2021.svg/960px-ABC_News_Live_logo_2021.svg.png" },
  { name: "NBC News NOW 美国新闻（1080p）", url: "https://d1si3n1st4nkgb.cloudfront.net/10502/88896001/hls/master.m3u8?ads.xumo_channelId=88896001", group: "美国", logo: "https://i.imgur.com/JZt2qh5.png" },
  { name: "Newsmax TV 美国新闻（1080p）", url: "https://nmx1ota.akamaized.net/hls/live/2107010/Live_1/index.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/8/85/Newsmax_logo.svg/960px-Newsmax_logo.svg.png" },
  { name: "Cheddar News 美国财经新闻（1080p）", url: "https://hls.livecdn.io/cheddar.com/cheddar/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/tuP9GW8.png" },
  { name: "Scripps News 美国新闻（720p）", url: "https://aka-live1050.delivery.roku.com/a48b72c9-5755-4ede-9dac-9e51e4ca5cc8/t2-origin/out/v1/live.m3u8", group: "美国", logo: "https://i.imgur.com/W0Jvi5o.png" },
  { name: "Fox Weather 美国天气（1080p）", url: "https://aka-live1050.delivery.roku.com/2ff50939-341e-4fa8-becf-718769322f14/t2-origin/out/v1/live.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/b/b9/Fox_Weather_logo.svg/960px-Fox_Weather_logo.svg.png" },
  { name: "AccuWeather NOW 美国天气（1080p）", url: "https://cdn-ue1-prod.tsv2.amagi.tv/linear/amg00684-accuweather-accuweather-plex/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/M8wbVYK.png" },
  { name: "WeatherNation 美国天气（1080p）", url: "https://aka-live1050.delivery.roku.com/90ba101a-eef0-4c48-b464-b5ef935b5dcb/t2-origin/out/v1/live.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/de/WeatherNation_Logo.svg/960px-WeatherNation_Logo.svg.png" },
  { name: "Court TV 美国法庭台（1080p）", url: "https://cdn-uw2-prod.tsv2.amagi.tv/linear/amg01438-ewscrippscompan-courttv-tablo/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/jOKA735.png" },
  { name: "ION TV 美国综合（1080p）", url: "https://wurlewscripps.global.transmit.live/hls/68b9b0338cacd6fc468c222c/v1/scripps_ion_1/vizio_us/latest/main/hls/playlist.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/2/28/Ion_logo.svg/960px-Ion_logo.svg.png" },
  { name: "ION Plus 美国综合（1080p）", url: "https://cdn-uw2-prod.tsv2.amagi.tv/linear/amg01438-ewscrippscompan-ionplus-tablo/playlist.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/3/31/ION_Plus_logo.svg/960px-ION_Plus_logo.svg.png" },
  { name: "ION Mystery 美国悬疑（1080p）", url: "https://bdd9b4ef.wurl.com/master/f36d25e7e52f1ba8d7e56eb859c636563214f541/Vml6aW9fSU9OTXlzdGVyeV9ITFM/playlist.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/f/fb/ION_Mystery_logo.svg/960px-ION_Mystery_logo.svg.png" },
  { name: "Comet 美国科幻（1080p）", url: "https://fast-channels.sinclairstoryline.com/COMET/index.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/9/97/Comet_logo.svg/960px-Comet_logo.svg.png" },
  { name: "Charge! 美国动作（1080p）", url: "https://fast-channels.sinclairstoryline.com/CHARGE/index.m3u8", group: "美国", logo: "https://static.wikia.nocookie.net/logopedia/images/0/09/Charge!_network_logo.png/revision/latest/scale-to-width-down/512/" },
  { name: "Bounce XL 美国综合（1080p）", url: "https://cdn-uw2-prod.tsv2.amagi.tv/linear/amg01438-ewscrippscompan-bouncexl-tablo/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/GzxgSkc.png" },
  { name: "Grit Xtra 美国西部（1080p）", url: "https://cdn-uw2-prod.tsv2.amagi.tv/linear/amg01438-ewscrippscompan-gritxtra-tablo/playlist.m3u8", group: "美国", logo: "https://provider-static.plex.tv/epg/cms/production/dbbb9bca-0b08-43b5-a0e7-715df9a6dbfd/_ChannelLogo_1500x1000.png" },
  { name: "Laff More 美国喜剧（1080p）", url: "https://amg01438-amg01438c45-vizio-us-9921.playouts.now.amagi.tv/playlist.m3u8", group: "美国", logo: "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcRXPeIq2FZZ0c0_tnS3yGsucfl43JFJS2VQ9w&s.png" },
  { name: "Estrella TV 美国西语（1080p）", url: "https://estrellatv-oando.amagi.tv/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/IZxjnyp.png" },
  { name: "Estrella News 美国西语新闻（1080p）", url: "https://estrella-news-oando.amagi.tv/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/HRrkhLq.png" },
  { name: "Univision 美国西语综合（1080p）", url: "https://streaming-live-fcdn.api.prd.univisionnow.com/unieast/unieast.isml/hls/unieast.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/af/Logo_Univision_2019.svg/960px-Logo_Univision_2019.svg.png" },
  { name: "TUDN 美国体育西语（1080p）", url: "https://streaming-live-fcdn.api.prd.univisionnow.com/tudn/tudn.isml/hls/tudn.m3u8", group: "美国", logo: "https://i.imgur.com/oT5CAvd.png" },
  { name: "beIN SPORTS XTRA 美国体育（1080p）", url: "https://bein-xtra-bein.amagi.tv/playlist.m3u8", group: "美国", logo: "https://i.ibb.co/HT49GPmB/XTRA-2.png" },
  { name: "Fubo Sports 美国体育（1080p）", url: "https://dnf08l6u6uxnz.cloudfront.net/master.m3u8", group: "美国", logo: "https://i.imgur.com/qFNRJLb.png" },
  { name: "Stadium 美国体育（1080p）", url: "https://wurl120sports.global.transmit.live/hls/6865b0ce3b41686108809e5a/v1/stadium_gracenote/vizio_us/latest/main/hls/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/SnZOiER.png" },
  { name: "QVC 美国购物（1080p）", url: "https://653db23c.wurl.com/v1/qvc_samsung/vizio_us/latest/main/hls/playlist.m3u8", group: "美国", logo: "https://play-lh.googleusercontent.com/58IEgCECrId5YdLMZWL9ohHzyZCY1lNduLVxK9QF1P5EZuSIJScTWEMaw2efd88zMkc" },
  { name: "HSN 美国购物（1080p）", url: "https://986a99ca.wurl.com/v1/hsn_samsung/vizio_us/latest/main/hls/playlist.m3u8", group: "美国", logo: "https://m.media-amazon.com/images/I/419RyCp4+WL.png" },
  { name: "PBS Nature 美国自然（1080p）", url: "https://d3mr43kyql7wgk.cloudfront.net/PBS_Nature.m3u8", group: "美国", logo: "https://i.imgur.com/Brry7cZ.png" },
  { name: "PBS Travel 美国旅游（1080p）", url: "https://d3hqevbyoxtkoi.cloudfront.net/PBS_Travel.m3u8", group: "美国", logo: "https://i.imgur.com/A6GXhta.png" },
  { name: "PBS Kids 美国儿童（720p）", url: "https://livestream.pbskids.org/out/v1/14507d931bbe48a69287e4850e53443c/est.m3u8", group: "美国", logo: "https://i.imgur.com/fg8c9WK.png" },
  { name: "Entertainment Tonight 美国娱乐（1080p）", url: "https://enterbcef94b.airspace-cdn.cbsivideo.com/master.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/3/3f/Entertainment_Tonight_2021.svg/960px-Entertainment_Tonight_2021.svg.png" },
  { name: "Circle Country 美国乡村音乐（1080p）", url: "https://circle-roku.amagi.tv/playlist.m3u8", group: "美国", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/7/78/Circle_Country_logo.webp/1280px-Circle_Country_logo.webp.png" },
  { name: "bon appétit 美国美食（1080p）", url: "https://bonappetit-samsung.amagi.tv/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/YhFFxlE.png" },
  { name: "Tastemade 美国美食旅游（1080p）", url: "https://rakutenaa-tm-intl-aus-rakuten-eu-n1gtg.amagi.tv/playlist/rakutenAA-tm-intl-aus-rakuten-eu/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/xP7Ehn8.png" },
  { name: "Curiosity NOW 美国纪录（1080p）", url: "https://eafbca58.wurl.com/master/319dc4325e352117ff2ba16d22f2fb8968990c39/U2VsZWN0VFZfQ3VyaW9zaXR5Tk9XVVNfSExT/playlist.m3u8", group: "美国", logo: "https://i.imgur.com/gJ9eMaG.png" },
  { name: "Outside TV 美国户外（1080p）", url: "https://outsidetv-firetv.amagi.tv/playlist.m3u8", group: "美国", logo: "https://www.cynopsis.com/wp-content/uploads/2018/02/outside-tv.png" },
  { name: "Red Bull TV 美国极限运动（1080p）", url: "https://0b73ace69ebb45eaa249bb87837cb958.mediatailor.us-west-2.amazonaws.com/v1/master/ba62fe743df0fe93366eba3a257d792884136c7f/LINEAR-644-WORBUSENFAST-LG_US/644/lgtv/hls/master/playlist.m3u8", group: "美国", logo: "https://images.pluto.tv/channels/5e7cb84a172a0f0007da69e4/colorLogoPNG.png" },
  { name: "CBC News Network 加拿大新闻（1080p）", url: "https://aka-live1050.delivery.roku.com/0c24a9ef-e9c3-485c-bf68-3f1ae5ef3e85/t2-origin/out/v1/live.m3u8", group: "加拿大", logo: "https://i.imgur.com/SjTdhvJ.png" },
  { name: "Radio-Canada 加拿大法语台（1080p）", url: "https://rcavlive-dai.akamaized.net/hls/live/696614/cancbftprem/master.m3u8", group: "加拿大", logo: "https://i.imgur.com/pFCJGj4.png" },
  { name: "Love Nature 加拿大自然（4K）", url: "https://pb-ehs1glsha1juy.akamaized.net/Love_Nature_4K.m3u8", group: "加拿大", logo: "https://tv.lovenature.com/wp-content/uploads/2024/10/LoveNature2024_Logo_full_colour-copy.png" },
  { name: "TSN The Ocho 加拿大体育（1080p）", url: "https://d3pnbvng3bx2nj.cloudfront.net/v1/master/3722c60a815c199d9c0ef36c5b73da68a62b09d1/cc-rds8g35qfqrnv/TSN_The_Ocho.m3u8", group: "加拿大", logo: "https://tvpnlogopus.samsungcloud.tv/platform/image/sourcelogo/vc/00/02/34/CA1400003R3_20240709T002034SQUARE.png" },
  { name: "Stingray Naturescape 加拿大风景（1080p）", url: "https://lotus.stingray.com/manifest/naturescape-a003-montreal/samsungtvplus/master.m3u8", group: "加拿大", logo: "https://i.imgur.com/882kd90.png" },
  { name: "Stingray Cityscapes 加拿大城市风景（1080p）", url: "https://aka-live1050.delivery.roku.com/7572d640-7373-4137-8b14-a3afff395349/t2-origin/out/v1/live.m3u8", group: "加拿大", logo: "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcRZlXPCl4ze9lr2DnadYazKxuyyEEWmgO1O1Q&s" },
  { name: "Stingray Cozy Cafe 加拿大咖啡馆（1080p）", url: "https://aka-live1050.delivery.roku.com/372c813e-1fb9-41d4-a4d0-5fbd803659c5/t2-origin/out/v1/live.m3u8", group: "加拿大", logo: "https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcT-PtqqxxfI0SgHcNO5YJqxdufqnVtPFwpDvQ&s" },
  { name: "Stingray Stargaze 加拿大星空（1080p）", url: "https://aka-live1050.delivery.roku.com/e315a33c-9101-4e32-b6ee-34fdc2988e17/t2-origin/out/v1/live.m3u8", group: "加拿大", logo: "https://www.stingray.com/wp-content/uploads/2026/01/stargaze_logo_200x98.png" },
  { name: "ZenLIFE 加拿大禅意（1080p）", url: "https://lotus.stingray.com/manifest/zenlife-zen001-montreal/samsungtvplus/master.m3u8", group: "加拿大", logo: "https://www.stingray.com/wp-content/uploads/2023/12/stingray_zenlifebystingray_white.svg" },
  { name: "Azteca Internacional 墨西哥国际（1080p）", url: "https://azt-mun.otteravision.com/azt/mun/mun.m3u8", group: "墨西哥", logo: "https://upload.wikimedia.org/wikipedia/commons/e/eb/Azteca_Internacional_logo_2023.png" },
  { name: "Azteca Uno 墨西哥综合（720p）", url: "https://azt-oo.otteravision.com/out/v1/da53d7d388be437e92bf8f464018eb48/index.m3u8", group: "墨西哥", logo: "https://i.imgur.com/rRxgBtI.png" },
  { name: "Canal Once 墨西哥公共台（1080p）", url: "https://vivo.canaloncelive.tv/securepkgr3/oncemexico/playlist.m3u8", group: "墨西哥", logo: "https://upload.wikimedia.org/wikipedia/commons/2/2b/Canal_Once_logo_2025.png" },
  { name: "Canal 22 墨西哥文化台（720p）", url: "https://5fc584f3f19c9.streamlock.net/canal22/smil:canal22.smil/playlist.m3u8", group: "墨西哥", logo: "https://i.imgur.com/6qiYvhe.png" },
  { name: "Imagen TV 墨西哥综合（720p）", url: "https://igd-it-runtime.otteravision.com/igd/it/it.m3u8", group: "墨西哥", logo: "https://i.imgur.com/lKrRvtS.png" },
  { name: "Mexiquense TV 墨西哥州台（1080p）", url: "https://5e50264bd6766.streamlock.net/mexiquense/videomexiquense/playlist.m3u8", group: "墨西哥", logo: "https://i.imgur.com/iVfzakA.png" },
  { name: "Nueve TV 墨西哥九台（1080p）", url: "https://5ca9af4645e15.streamlock.net/nuevetv/videonuevetv/.m3u8", group: "墨西哥", logo: "https://i.imgur.com/3fzB7zY.png" },
  { name: "AMX Noticias 墨西哥新闻（720p）", url: "https://5e50264bd6766.streamlock.net/mexiquense2/videomexiquense2/playlist.m3u8", group: "墨西哥", logo: "https://i.imgur.com/snIU1UA.jpg" },
  { name: "Justicia TV 墨西哥司法台（720p）", url: "https://live-scjn.ovp-vivaro.digital/ovp-origin/638a22b47746d/playlist.m3u8", group: "墨西哥", logo: "https://i.imgur.com/zyAS1hk.png" },
];

// 中东/俄罗斯预置（2027-01-02 用户要求以色列/土耳其/迪拜阿联酋/俄罗斯）：
// 以色列10+土耳其14+阿联酋10+俄罗斯8=42台，逐个实测清单+分片，1080p为主。
// 迪拜官方流连不上、来路不明IP源不放，阿联酋以沙迦/阿治曼/Al Arabiya等补齐。
const PRESET_CHANNELS_V13 = [
  { name: "Kan 11 以色列公共台（1080p）", url: "https://kancdn.medonecdn.net/livehls/oil/kancdn-live/live/kan11/live.livx/playlist.m3u8", group: "以色列", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/c/c8/Kan11Logo.svg/960px-Kan11Logo.svg.png" },
  { name: "Keshet 12 以色列综合（1080p）", url: "https://r.il.cdn-redge.media/livehls/oil/freetv/live/keshet_12/live.livx/playlist.m3u8", group: "以色列", logo: "https://i.imgur.com/fY3eakc.png" },
  { name: "Channel 13 以色列综合（720p）", url: "https://d2xg1g9o5vns8m.cloudfront.net/out/v1/0855d703f7d5436fae6a9c7ce8ca5075/index.m3u8", group: "以色列", logo: "https://i.imgur.com/eFM3bTq.png" },
  { name: "Makan 33 以色列阿拉伯语台（1080p）", url: "https://kancdn.medonecdn.net/livehls/oil/kancdn-live/live/makan/live.livx/playlist.m3u8", group: "以色列", logo: "https://i.imgur.com/RVtQTed.png" },
  { name: "Kan Educational 以色列教育台（1080p）", url: "https://kancdn.medonecdn.net/livehls/oil/kancdn-live/live/kan_edu/live.livx/playlist.m3u8", group: "以色列", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/6/6b/KanHinuchit.svg/960px-KanHinuchit.svg.png" },
  { name: "Knesset 以色列议会台（1080p）", url: "https://r.il.cdn-redge.media/livehls/oil/freetv/live/kneset/live.livx/playlist.m3u8", group: "以色列", logo: "https://i.imgur.com/QXB1jv8.png" },
  { name: "i24NEWS 以色列新闻希伯来语（1080p）", url: "https://i24newshebrew-cdn.encoders.immergo.tv/master.m3u8", group: "以色列", logo: "https://www.i24news.tv/images/favicon.png" },
  { name: "i24NEWS 以色列新闻法语（1080p）", url: "https://i24newsfrench-cdn.encoders.immergo.tv/master.m3u8", group: "以色列", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/7/79/LOGO_i24NEWS.png/960px-LOGO_i24NEWS.png" },
  { name: "i24NEWS 以色列新闻阿拉伯语（1080p）", url: "https://hlspackager.akamaized.net/live/DB/i24_ARABIC/HLS/i24_ARABIC.m3u8", group: "以色列", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/7/79/LOGO_i24NEWS.png/960px-LOGO_i24NEWS.png" },
  { name: "5Sport 以色列体育（1080p）", url: "https://r.il.cdn-redge.media/livehls/oil/freetv/live/sport_5/live.livx/playlist.m3u8", group: "以色列", logo: "https://i.imgur.com/dRVsB89.png" },
  { name: "TRT 1 土耳其一台（1440p）", url: "https://tv-trt1.medya.trt.com.tr/master.m3u8", group: "土耳其", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/8/85/TRT_1_logo_%282021-%29.svg/960px-TRT_1_logo_%282021-%29.svg.png" },
  { name: "TRT Haber 土耳其新闻（1440p）", url: "https://tv-trthaber.medya.trt.com.tr/master.m3u8", group: "土耳其", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/7/72/TRT_Haber_Eyl%C3%BCl_2020_Logo.svg/960px-TRT_Haber_Eyl%C3%BCl_2020_Logo.svg.png" },
  { name: "TRT Müzik 土耳其音乐（1440p）", url: "https://tv-trtmuzik.medya.trt.com.tr/master.m3u8", group: "土耳其", logo: "https://i.imgur.com/JgUzRH8.png" },
  { name: "TRT Türk 土耳其国际（1440p）", url: "https://tv-trtturk.medya.trt.com.tr/master.m3u8", group: "土耳其", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d2/TRT_T%C3%BCrk_logo.svg/960px-TRT_T%C3%BCrk_logo.svg.png" },
  { name: "Kanal D 土耳其综合（1080p）", url: "https://demiroren.daioncdn.net/kanald/kanald.m3u8?app=kanald_web&ce=3", group: "土耳其", logo: "https://i.imgur.com/9o1atM6.png" },
  { name: "NTV 土耳其新闻（1080p）", url: "https://dogus.daioncdn.net/ntv/ntv.m3u8?app=ntv_web", group: "土耳其", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/0/0c/NTV_%28Turkey%29_logo.svg/960px-NTV_%28Turkey%29_logo.svg.png" },
  { name: "A Haber 土耳其新闻（1080p）", url: "https://rnttwmjcin.turknet.ercdn.net/lcpmvefbyo/ahaber/ahaber.m3u8", group: "土耳其", logo: "https://upload.wikimedia.org/wikipedia/commons/7/7c/Ahaber_Logo.png" },
  { name: "Beyaz TV 土耳其综合（1080p）", url: "https://beyaztv-live.daioncdn.net/beyaztv/beyaztv.m3u8", group: "土耳其", logo: "https://i.imgur.com/uykIdML.png" },
  { name: "360 土耳其综合（1080p）", url: "https://360tv-live.lg.mncdn.com/tv360_turkmedya/live.m3u8", group: "土耳其", logo: "https://i.imgur.com/agn47sQ.png" },
  { name: "Halk TV 土耳其新闻（1080p）", url: "https://halktv-live.daioncdn.net/halktv/halktv.m3u8", group: "土耳其", logo: "https://i.imgur.com/xM0HA30.png" },
  { name: "Bloomberg HT 土耳其财经（720p）", url: "https://ciner.daioncdn.net/bloomberght/bloomberght.m3u8?app=web", group: "土耳其", logo: "https://i.imgur.com/bmkXfIE.png" },
  { name: "Kral Pop 土耳其音乐（720p）", url: "https://dogus.daioncdn.net/kralpoptv/kralpoptv.m3u8?app=kralpoptv_web", group: "土耳其", logo: "https://i.imgur.com/ch365lh.png" },
  { name: "TRT World 土耳其英文新闻（1440p）", url: "https://tv-trtworld.medya.trt.com.tr/master.m3u8", group: "土耳其", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/2/27/TRT_World.svg/960px-TRT_World.svg.png" },
  { name: "TRT Arabi 土耳其阿拉伯语台（1440p）", url: "https://tv-trtarabi.medya.trt.com.tr/master.m3u8", group: "土耳其", logo: "" },
  { name: "Al Mashhad 阿联酋新闻（1080p）", url: "https://amg30483-amg30483c23-amgplt0794.playout.now3.amagi.tv/ts-ap-s1-n1/playlist/amg30483-amg30483c23-amgplt0794/playlist.m3u8?ads.appname=[APP_NAME]&ads.appstoreurl=[APP_STOREURL]&ads.appversion=[APP_VERSION]&ads.bundleid=[APP_BUNDLE]&ads.coppa=0&ads.country=[COUNTRY]&ads.deviceid=[DEVICE_ID]&ads.devicemake=[DEVICE_MAKE]&ads.devicemodel=[DEVICE_MODEL]&ads.devicetype=[DEVICE_TYPE]&ads.donotsell=[DNS]&ads.fck=[FCK]&ads.gdpr=[GDPR]&ads.gdprconsent=[GDPR_CONSENT]&ads.givn=[NONCE]&ads.ic=[IC]&ads.ifa=[IFA]&ads.ifatype=[IFA_TYPE]&ads.ip=[IP]&ads.lat=[LMT]&ads.network_name=[networkname]&ads.targetad=[TARGETAD_ALLOWED]&ads.ua=[UA]&ads.usprivacy=[US_PRIVACY]&ads.viewsize=[VIEWSIZE]", group: "阿联酋", logo: "https://i.imgur.com/6G6fxs5.png" },
  { name: "CNBC Arabiya 阿联酋财经（1080p）", url: "https://cnbc-live.akamaized.net/cnbc/master.m3u8", group: "阿联酋", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/e/ea/CNBC_Arabia_2025.svg/960px-CNBC_Arabia_2025.svg.png" },
  { name: "Al Wousta 阿联酋沙迦中部台（1080p）", url: "https://svs.itworkscdn.net/alwoustalive/alwoustatv.smil/playlist.m3u8", group: "阿联酋", logo: "https://i.imgur.com/zgMqQPQ.png" },
  { name: "Al Arabiya 阿联酋阿拉伯新闻（1080p）", url: "https://live.alarabiya.net/alarabiapublish/alarabiya.smil/playlist.m3u8", group: "阿联酋", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/8/8f/Al_Arabiya_logo.svg/960px-Al_Arabiya_logo.svg.png" },
  { name: "Al Hadath 阿联酋事件新闻（1080p）", url: "https://live.alarabiya.net/alarabiapublish/alhadath.smil/playlist.m3u8", group: "阿联酋", logo: "" },
  { name: "Sky News Arabia 阿联酋天空新闻阿拉伯语（1080p）", url: "https://stream.skynewsarabia.com/hls/sna.m3u8", group: "阿联酋", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/6/6c/Sky_News_Arabia_logo.svg/960px-Sky_News_Arabia_logo.svg.png" },
  { name: "RT Documentary 俄罗斯纪录俄语（1080p）", url: "https://rt-doc.rttv.com/dvr/rtdru/playlist.m3u8", group: "俄罗斯", logo: "https://i.imgur.com/aeu5zIC.png" },
  { name: "Euronews 欧洲新闻俄语（720p）", url: "https://cdn-euronews.akamaized.net/live/eds/euronews-ru/25071/index.m3u8", group: "俄罗斯", logo: "https://i.imgur.com/8t9mdg9.png" },
  { name: "Current Time 俄罗斯俄语新闻（1080p）", url: "https://rfe-ingest.akamaized.net/hls/live/2033043/tvmc05/master.m3u8", group: "俄罗斯", logo: "https://i.imgur.com/hKo8ApU.png" },
  { name: "Zvezda 俄罗斯红星台（1080p）", url: "https://tvzvezda.bonus-tv.ru/cdn/tvzvezda/playlist.m3u8", group: "俄罗斯", logo: "https://i.imgur.com/4PAcpfM.png" },
  { name: "NTV 俄罗斯综合（720p）", url: "https://cdn.ntv.ru/vitrina/index.m3u8", group: "俄罗斯", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/1/1a/NTV_logo_2003.svg/1280px-NTV_logo_2003.svg.png" },
  { name: "Smotrim 俄罗斯侦探台（1080p）", url: "https://live-vgtrksmotrim.cdnvideo.ru/vgtrksmotrim/smotrim-live-01.smil/playlist.m3u8", group: "俄罗斯", logo: "https://cdn-st3.smotrim.ru/vh/pictures/svg/444/241/8.svg" },
  { name: "RT 俄罗斯英文新闻（1080p）", url: "https://rt-glb.rttv.com/live/rtnews/playlist.m3u8", group: "俄罗斯", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a0/RT_logo.svg/960px-RT_logo.svg.png" },
  { name: "RT 俄罗斯西语新闻（1080p）", url: "https://rt-esp.rttv.com/live/rtesp/playlist.m3u8", group: "俄罗斯", logo: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a0/RT_logo.svg/960px-RT_logo.svg.png" },
];

// 阿联酋补齐4台（2027-01-02 首批漏种，实测清单+分片通）
const PRESET_CHANNELS_V14 = [
  { name: "Sharjah TV 阿联酋沙迦台（1080p）", url: "https://live.kwikmotion.com/smc1live/smc1tv.smil/playlist.m3u8", group: "阿联酋", logo: "https://maraya.faulio.com/storage/mediagallery/bd/e5/fullhd_e2d4b08eb269edbf134b01459cc79b9802f63b8b.png" },
  { name: "Sharjah 2 阿联酋沙迦二台（1080p）", url: "https://svs.itworkscdn.net/smc2live/smc2tv.smil/playlist.m3u8", group: "阿联酋", logo: "https://i.imgur.com/Wd3Xvd1.png" },
  { name: "Ajman TV 阿联酋阿治曼台（720p）", url: "https://cdn1.logichost.in/ajmantv/live/playlist.m3u8", group: "阿联酋", logo: "https://i.imgur.com/hVNIwgE.png" },
  { name: "MBC Persia 阿联酋波斯语台（1080p）", url: "https://shd-gcp-live.edgenextcdn.net/live/bitmovin-mbc-persia/818ee8e4b592dc497608f066d825bfb4/index.m3u8", group: "阿联酋", logo: "https://i.imgur.com/4FXiyjn.png" },
];

// 加拿大补齐8台（2027-01-02 用户说加拿大少了，实测清单+分片通）
const PRESET_CHANNELS_V15 = [
  { name: "CityNews Toronto 加拿大多伦多新闻（720p）", url: "https://citynewsregional.akamaized.net/hls/live/1024052/Regional_Live_7/master.m3u8", group: "加拿大", logo: "https://m.media-amazon.com/images/I/51Icdznow+L.png" },
  { name: "CityNews Vancouver 加拿大温哥华新闻（720p）", url: "https://citynewsregional.akamaized.net/hls/live/1024054/Regional_Live_9/master.m3u8", group: "加拿大", logo: "https://m.media-amazon.com/images/I/51Icdznow+L.png" },
  { name: "CityNews Calgary 加拿大卡尔加里新闻（720p）", url: "https://citynewsregional.akamaized.net/hls/live/1024053/Regional_Live_8/master.m3u8", group: "加拿大", logo: "https://m.media-amazon.com/images/I/51Icdznow+L.png" },
  { name: "Knowledge Network 加拿大知识台（720p）", url: "https://d1wal6k3d7ssin.cloudfront.net/out/v1/ea91db0906c847a4931b46a9ec36e77b/index.m3u8", group: "加拿大", logo: "https://i.imgur.com/VfofmZZ.png" },
  { name: "INWILD 加拿大野生动物（1080p）", url: "https://amg00861-terninternation-inwild-samsunguk-w5wic.amagi.tv/playlist/amg00861-terninternation-inwild-samsunguk/playlist.m3u8", group: "加拿大", logo: "https://cdn.uc.assets.prezly.com/92770c71-9d6f-400f-8311-38e9cfec52c2/InWild_landscape-green.png" },
  { name: "Autentic History 加拿大历史纪录（1080p）", url: "https://9e754fa707344ccca6d84955c8fcaf36.mediatailor.us-east-1.amazonaws.com/v1/master/44f73ba4d03e9607dcd9bebdcb8494d86964f1d8/RlaxxTV-eu_AutenticHistory/playlist.m3u8", group: "加拿大", logo: "https://d3b6luslimvglo.cloudfront.net/images/79/rlaxximages/channels-rescaled/icon-white/autentichistory_white.png" },
  { name: "Autentic Travel 加拿大旅游纪录（1080p）", url: "https://cb0c87cc605942ff9766a4e6744bbadc.mediatailor.us-east-1.amazonaws.com/v1/master/44f73ba4d03e9607dcd9bebdcb8494d86964f1d8/RlaxxTV-eu_AutenticTravel/playlist.m3u8", group: "加拿大", logo: "https://d3b6luslimvglo.cloudfront.net/images/79/rlaxximages/channels-rescaled/icon-white/autentictravel_white.png" },
  { name: "Game+ 加拿大电竞游戏（720p）", url: "https://a-cdn.klowdtv.com/live2/fntsy_720p/playlist.m3u8", group: "加拿大", logo: "https://i.imgur.com/Lj69WbR.png" },
];

// 日本/韩国补台（2027-01-02 用户要求多新增，实测清单+分片，低清400p不放）
const PRESET_CHANNELS_V16 = [
  { name: "QVC 日本购物（1080p）", url: "https://d1flvb4iqlercm.cloudfront.net/live/live_1080p_2nd.m3u8", group: "日本", logo: "https://i.imgur.com/6TWUVrh.png" },
  { name: "Weathernews 日本天气（720p）", url: "https://rch01e-alive-hls.akamaized.net/38fb45b25cdb05a1/out/v1/4e907bfabc684a1dae10df8431a84d21/index.m3u8", group: "日本", logo: "https://i.imgur.com/A8uRSTS.png" },
  { name: "GSTV 日本购物（720p）", url: "https://japaneast.av.mk.io/mediakindcdn-mediakind/ca01a143-f823-4432-b670-c22ff9643ce4/index.qfm/manifest(format=m3u8-cmaf)", group: "日本", logo: "https://i.imgur.com/ECnVG5I.png" },
  { name: "CGNTV Japan 日本台（1080p）", url: "https://d2p4mrcwl6ly4.cloudfront.net/out/v1/8d50f69fdbbf411a8d302743e4263716/CGNWebLiveJP.m3u8", group: "日本", logo: "https://i.imgur.com/5LNZeVq.png" },
  { name: "Arirang TV 韩国国际（1080p）", url: "https://amdlive-ch04-ctnd-com.akamaized.net/arirang_4ch/smil:arirang_4ch.smil/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/Asu5pE9.png" },
  { name: "KTV 韩国国政台（1080p）", url: "https://hlive.ktv.go.kr/live/klive_h.stream/playlist.m3u8", group: "韩国", logo: "" },
  { name: "Gugak TV 韩国国乐台（1080p）", url: "https://mgugaklive.nowcdn.co.kr/gugakvideo/gugakvideo.stream/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/Ey7Htm8.png" },
  { name: "BTN TV 韩国台（1080p）", url: "https://btn.nowcdn.co.kr/btn/btnlive2m/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/sOoS7RQ.png" },
  { name: "TBS TV 韩国首尔台（1080p）", url: "https://cdntv.tbs.seoul.kr/tbs/tbs_tv_web.smil/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/iOnWS6V.png" },
  { name: "WBC TV 韩国台（1080p）", url: "https://hls.midibus.kinxcdn.com/live/ch_19b36d47/19b81079d4dfc4f7/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/IkFev3L.png" },
  { name: "FGTV 韩国台（720p）", url: "https://fgtvlive.fgtv.com/smil:fgtv.smil/playlist.m3u8", group: "韩国", logo: "" },
  { name: "GS Shop 韩国购物（720p）", url: "https://gstv-gsshop.gsshop.com/gsshop_hd/gsshop_hd.stream/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/F7QDbEy.png" },
  { name: "GS My Shop 韩国购物（720p）", url: "https://gstv-myshop.gsshop.com/myshop_hd/myshop_hd.stream/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/ETPQwui.png" },
  { name: "Lotte Home Shopping 韩国乐天购物（720p）", url: "https://pchlslivesw.lotteimall.com/live/livestream/lotteimalllive_mp4.m3u8", group: "韩国", logo: "https://i.imgur.com/dJeNehc.png" },
  { name: "Shinsegae TV Shopping 韩国新世界购物（1080p）", url: "https://liveout.catenoid.net/live-02-shinsegaetvshopping/shinsegaetvshopping_720p/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/Hq3yjqA.png" },
  { name: "W Shopping 韩国购物（720p）", url: "https://liveout.catenoid.net/live-05-wshopping/wshopping_1500k/playlist.m3u8", group: "韩国", logo: "https://i.imgur.com/hfXjVJd.png" },
];







function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || p[0] === 0 ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224;
  }
  const s = ip.toLowerCase();
  return s === '::1' || s.startsWith('fe80') || s.startsWith('fc') || s.startsWith('fd') ||
    s.startsWith('::ffff:127.') || s.startsWith('::ffff:10.') || s.startsWith('::ffff:192.168.');
}

/** 校验外部 URL：只允许 http/https，且域名不能解析到内网/本机（防 SSRF 偷内网/偷流量） */
async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new Error('地址格式不对，要 http:// 或 https:// 开头'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('只支持 http/https 地址');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal'))
    throw new Error('不能填本机/内网地址');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('不能填内网 IP 地址');
    return u;
  }
  const addrs = await dns.lookup(host, { all: true }).catch(() => null);
  if (!addrs || !addrs.length) throw new Error('域名解析失败，检查地址对不对');
  if (addrs.some(a => isPrivateIp(a.address))) throw new Error('该域名指向内网地址，已拦截');
  return u;
}

/** 带 SSRF 校验的 fetch：手动跟跳转，每跳都重新校验 */
async function safeFetch(raw, opts = {}, hops = 0) {
  const u = await assertPublicUrl(raw);
  const r = await fetch(u, {
    ...opts, redirect: 'manual',
    headers: { 'User-Agent': 'Mozilla/5.0', ...(opts.headers || {}) },
    signal: opts.signal || AbortSignal.timeout(20000),
  });
  if ([301, 302, 303, 307, 308].includes(r.status)) {
    const loc = r.headers.get('location');
    if (!loc || hops >= 4) throw new Error('直播源跳转太多次或没给新地址');
    return safeFetch(new URL(loc, u).href, opts, hops + 1);
  }
  return { res: r, finalUrl: u.href };
}

/** 解析 m3u 播放列表：#EXTINF 的 tvg-logo / group-title / 频道名 + 下一行地址 */
function parseM3u(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attr = k => {
        const m = line.match(new RegExp(k + '="([^"]*)"', 'i'));
        return m ? m[1].trim() : '';
      };
      const name = line.slice(line.lastIndexOf(',') + 1).trim();
      pending = { name: name || '未命名频道', logo: attr('tvg-logo'), group: attr('group-title') || '未分组' };
    } else if (line.startsWith('#')) {
      continue;
    } else if (/^https?:\/\//i.test(line)) {
      out.push({ ...(pending || { name: line, logo: '', group: '未分组' }), url: line });
      pending = null;
      if (out.length >= 2000) break;
    }
  }
  return out;
}

/** 把 m3u8 清单里的分片/子清单地址改写成走本服务器代理，解决跨域 */
function rewriteM3u8(text, baseUrl, proxyPrefix) {
  const wrap = uri => {
    try { return proxyPrefix + encodeURIComponent(new URL(uri, baseUrl).href); }
    catch { return uri; }
  };
  return String(text).split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, uri) => `URI="${wrap(uri)}"`);
    return wrap(t);
  }).join('\n');
}

const LOGO = require('./logo');
module.exports = function createTv(deps) {
  const { getPrisma, esc, page, requireAuthPage, requireAuthApi,
    playLinesWithIp, flagImg, getProxySecret, sharedKeyOk } = deps;
  // 五区域线路：代理转发可走所选区域域名（手机→区域实例→源站→直播源）。
  // 跨域名时登录 cookie 带不过去，故页面发短期签名令牌（12 小时）给代理校验，
  // 令牌只认 /tv/proxy，过期刷新电视台页面即换新。
  const proxyToken = () => {
    const secret = getProxySecret && getProxySecret();
    if (!secret) return '';
    const exp = Date.now() + 12 * 3600 * 1000;
    const sig = crypto.createHmac('sha256', secret).update('tvproxy:' + exp).digest('hex');
    return exp + '.' + sig;
  };
  const validProxyToken = t => {
    const secret = getProxySecret && getProxySecret();
    if (!secret || !t) return false;
    const [exp, sig] = String(t).split('.');
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    const expect = crypto.createHmac('sha256', secret).update('tvproxy:' + exp).digest('hex');
    const a = Buffer.from(sig), b = Buffer.from(expect);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const mem = [];
  let tableReady = null;
  function ensureTable() {
    const prisma = getPrisma();
    if (!prisma) return Promise.resolve(false);
    if (!tableReady) tableReady = prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS tv_channels (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
        logo TEXT DEFAULT '', group_name TEXT DEFAULT '未分组',
        favorite BOOLEAN DEFAULT FALSE, sort INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW())`)
      .then(() => true).catch(e => { tableReady = null; throw e; });
    return tableReady;
  }
  const rowOut = r => ({
    id: r.id, name: r.name, url: r.url, logo: r.logo || '',
    group: r.group_name || r.group || '未分组', favorite: !!r.favorite,
  });
  let channelsCache = { at: 0, data: null };
  const bustChannelsCache = () => { channelsCache.at = 0; };
  async function listChannels() {
    if (channelsCache.data && Date.now() - channelsCache.at < 60000) return channelsCache.data;
    const prisma = getPrisma();
    let data;
    if (!prisma) data = mem.map(rowOut);
    else {
      await ensureTable();
      const rows = await prisma.$queryRawUnsafe(
        'SELECT id,name,url,logo,group_name,favorite FROM tv_channels ORDER BY favorite DESC, group_name, sort, created_at');
      data = rows.map(rowOut);
    }
    channelsCache = { at: Date.now(), data };
    return data;
  }
  async function addChannels(list) {
    const prisma = getPrisma();
    // 按名称+地址唯一（预置种子），同时保留原有按地址去重：已有/同批重复都只留一份
    const key = c => String(c.name || '').trim() + '\n' + String(c.url || '').trim();
    const rows = await listChannels();
    const existingKeys = new Set(rows.map(key));
    const existingUrls = new Set(rows.map(c => String(c.url || '').trim()));
    const seen = new Set();
    const fresh = list.filter(c => {
      if (!c.url) return false;
      const k = key(c), u = String(c.url).trim();
      if (existingKeys.has(k) || existingUrls.has(u) || seen.has(k) || seen.has(u)) return false;
      seen.add(k); seen.add(u);
      return true;
    });
    if (!prisma) {
      for (const c of fresh) mem.push({ id: crypto.randomUUID(), favorite: false, ...c });
      return fresh.length;
    }
    await ensureTable();
    let n = 0;
    for (const c of fresh) {
      await prisma.$executeRawUnsafe(
        'INSERT INTO tv_channels(id,name,url,logo,group_name) VALUES($1,$2,$3,$4,$5)',
        crypto.randomUUID(), String(c.name).slice(0, 200), c.url,
        String(c.logo || '').slice(0, 500), String(c.group || '未分组').slice(0, 100));
      n++;
    }
    if (n) bustChannelsCache();
    return n;
  }
  let seeding = null;
  let seedFailures = 0, seedNextAt = 0, seedDone = false;
  async function dedupePresets() {
    // 清理已重复的预置频道：只处理名称+地址与预置完全一致的行，每组留一份
    // （优先留已收藏的，其次最早建的）；用户自定义频道一概不动
    const prisma = getPrisma();
    const presetKeys = new Set([...PRESET_CHANNELS, ...PRESET_CHANNELS_V2, ...PRESET_CHANNELS_V3, ...PRESET_CHANNELS_V4, ...PRESET_CHANNELS_V5, ...PRESET_CHANNELS_V6, ...PRESET_CHANNELS_V7, ...PRESET_CHANNELS_V8, ...PRESET_CHANNELS_V9, ...PRESET_CHANNELS_V10, ...PRESET_CHANNELS_V11, ...PRESET_CHANNELS_V12, ...PRESET_CHANNELS_V13, ...PRESET_CHANNELS_V14, ...PRESET_CHANNELS_V15, ...PRESET_CHANNELS_V16].map(c => c.name + '\n' + c.url));
    if (!prisma) {
      const seen = new Set();
      for (let i = mem.length - 1; i >= 0; i--) {
        const k = mem[i].name + '\n' + mem[i].url;
        if (!presetKeys.has(k)) continue;
        if (seen.has(k)) mem.splice(i, 1); else seen.add(k);
      }
      return;
    }
    await ensureTable();
    const rows = await prisma.$queryRawUnsafe(
      'SELECT id,name,url,favorite,created_at FROM tv_channels ORDER BY favorite DESC, created_at ASC, id ASC');
    const seen = new Set();
    for (const r of rows) {
      const k = r.name + '\n' + r.url;
      if (!presetKeys.has(k)) continue;
      if (!seen.has(k)) { seen.add(k); continue; }
      await prisma.$executeRawUnsafe('DELETE FROM tv_channels WHERE id=$1', r.id);
    }
  }
  function seedIfEmpty() {
    if (seedDone) return Promise.resolve();
    if (Date.now() < seedNextAt) return Promise.resolve();
    // 并发打开页面时只跑一份种子，避免竞态插出重复预置
    if (!seeding) seeding = (async () => {
      try {
        await dedupePresets();
        // 首次打开预置两个有效频道+测试流；用户删掉预置后不反复补回
        const rows = await listChannels();
        if (!rows.length) await addChannels(PRESET_CHANNELS);
        else if (rows.length === 1 && rows[0].group === '测试') await addChannels(PRESET_CHANNELS.slice(0, 2));
        // 香港影视预置只补一次（tv_meta 标记），用户删掉后不反复补回；去重靠 addChannels
        const prisma = getPrisma();
        if (prisma) {
          await prisma.$executeRawUnsafe(
            'CREATE TABLE IF NOT EXISTS tv_meta (key TEXT PRIMARY KEY, value TEXT)');
          const done = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v2_hk'");
          if (!done.length) {
            await addChannels(PRESET_CHANNELS_V2);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v2_hk','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '香港影视')) {
          await addChannels(PRESET_CHANNELS_V2);
        }
        // 台湾影视预置只补一次，规则同香港影视
        if (prisma) {
          const doneTw = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v3_tw'");
          if (!doneTw.length) {
            await addChannels(PRESET_CHANNELS_V3);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v3_tw','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '台湾影视')) {
          await addChannels(PRESET_CHANNELS_V3);
        }
        // 卫视预置只补一次，规则同上
        if (prisma) {
          const doneCctv = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v4_cctv'");
          if (!doneCctv.length) {
            await addChannels(PRESET_CHANNELS_V4);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v4_cctv','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '卫视')) {
          await addChannels(PRESET_CHANNELS_V4);
        }
        // 央视预置撤下：已入库的 CCTV-1/6/8 预置行一次性删除
        // （只删名称+地址与预置完全一致的行，自定义频道不动；删后不补回）
        if (prisma) {
          const doneRm = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v6_remove_cctv'");
          if (!doneRm.length) {
            for (const [name, url] of REMOVED_CCTV_PRESETS)
              await prisma.$executeRawUnsafe(
                'DELETE FROM tv_channels WHERE name=$1 AND url=$2', name, url);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v6_remove_cctv','1') ON CONFLICT(key) DO NOTHING");
          }
        } else {
          const rmKeys = new Set(REMOVED_CCTV_PRESETS.map(([n, u]) => n + '\n' + u));
          for (let i = mem.length - 1; i >= 0; i--)
            if (rmKeys.has(mem[i].name + '\n' + mem[i].url)) mem.splice(i, 1);
        }
        // 其他卫视 HD 预置只补一次，规则同上
        if (prisma) {
          const doneWs = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v7_weishi_hd'");
          if (!doneWs.length) {
            await addChannels(PRESET_CHANNELS_V5);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v7_weishi_hd','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.name === '浙江卫视高清')) {
          await addChannels(PRESET_CHANNELS_V5);
        }
        // 河北卫视用户不要 720p：已入库 720 行一次性换回 4K live101
        if (prisma) {
          const doneHb = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v9_hebei_4k'");
          if (!doneHb.length) {
            await prisma.$executeRawUnsafe(
              "UPDATE tv_channels SET url='https://event.pull.hebtv.com/live/live101.m3u8' WHERE name='河北卫视高清' AND url='https://event.pull.hebtv.com/live/live101_720p.m3u8'");
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v9_hebei_4k','1') ON CONFLICT(key) DO NOTHING");
          }
        } else {
          for (const c of mem)
            if (c.name === '河北卫视高清' && c.url === 'https://event.pull.hebtv.com/live/live101_720p.m3u8')
              c.url = 'https://event.pull.hebtv.com/live/live101.m3u8';
        }
        // 美国/法国/英国/新加坡/日本预置只补一次，规则同上
        if (prisma) {
          const doneWorld = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v10_world'");
          if (!doneWorld.length) {
            await addChannels(PRESET_CHANNELS_V6);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v10_world','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '日本')) {
          await addChannels(PRESET_CHANNELS_V6);
        }
        // 全球电影 HD 预置只补一次，规则同上
        if (prisma) {
          const doneMovies = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v11_movies'");
          if (!doneMovies.length) {
            await addChannels(PRESET_CHANNELS_V7);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v11_movies','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '全球电影')) {
          await addChannels(PRESET_CHANNELS_V7);
        }
        // 音乐频道预置只补一次，规则同上
        if (prisma) {
          const doneMusic = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v12_music'");
          if (!doneMusic.length) {
            await addChannels(PRESET_CHANNELS_V8);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v12_music','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '音乐频道')) {
          await addChannels(PRESET_CHANNELS_V8);
        }
        // 全球扩充 66 台预置只补一次，规则同上
        if (prisma) {
          const doneGlobal = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v13_global66'");
          if (!doneGlobal.length) {
            await addChannels(PRESET_CHANNELS_V9);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v13_global66','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.name === '浙江国际频道（1080p）')) {
          await addChannels(PRESET_CHANNELS_V9);
        }
        // 央视官方 CDN 预置只补一次（2026-12-19 手机直连复测加回，规则同上）
        if (prisma) {
          const doneCctvHd = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v15_cctv_hd'");
          if (!doneCctvHd.length) {
            await addChannels(PRESET_CHANNELS_V10);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v15_cctv_hd','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.name === 'CCTV-1 综合（1080p）')) {
          await addChannels(PRESET_CHANNELS_V10);
        }
        // 欧洲国家预置只补一次（2027-01-02 实测27台，规则同上）
        if (prisma) {
          const doneEu = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v16_europe'");
          if (!doneEu.length) {
            await addChannels(PRESET_CHANNELS_V11);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v16_europe','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '欧洲国家')) {
          await addChannels(PRESET_CHANNELS_V11);
        }
        // 美国/加拿大/墨西哥预置只补一次（2027-01-02 实测54台，规则同上）
        if (prisma) {
          const doneNa = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v17_north_america'");
          if (!doneNa.length) {
            await addChannels(PRESET_CHANNELS_V12);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v17_north_america','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '墨西哥')) {
          await addChannels(PRESET_CHANNELS_V12);
        }
        // 以色列/土耳其/阿联酋/俄罗斯预置只补一次（2027-01-02 实测42台，规则同上）
        if (prisma) {
          const doneMe = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v18_middle_east'");
          if (!doneMe.length) {
            await addChannels(PRESET_CHANNELS_V13);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v18_middle_east','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '以色列')) {
          await addChannels(PRESET_CHANNELS_V13);
        }
        if (prisma) {
          const doneAe = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v19_uae_extra'");
          if (!doneAe.length) {
            await addChannels(PRESET_CHANNELS_V14);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v19_uae_extra','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.name.startsWith('Sharjah TV'))) {
          await addChannels(PRESET_CHANNELS_V14);
        }
        if (prisma) {
          const doneCa = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v20_canada_extra'");
          if (!doneCa.length) {
            await addChannels(PRESET_CHANNELS_V15);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v20_canada_extra','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.name.startsWith('CityNews Toronto'))) {
          await addChannels(PRESET_CHANNELS_V15);
        }
        if (prisma) {
          const doneJk = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v21_japan_korea'");
          if (!doneJk.length) {
            await addChannels(PRESET_CHANNELS_V16);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v21_japan_korea','1') ON CONFLICT(key) DO NOTHING");
          }
        } else if (!mem.some(c => c.group === '韩国')) {
          await addChannels(PRESET_CHANNELS_V16);
        }
        // 高清台标补填只补一次（2026-12-19 用户：台标要用高清）：只更新 logo
        // 为空的预置行（名称+地址完全一致），用户自己填的台标不覆盖。
        const allPresets = [...PRESET_CHANNELS, ...PRESET_CHANNELS_V2, ...PRESET_CHANNELS_V3,
          ...PRESET_CHANNELS_V4, ...PRESET_CHANNELS_V5, ...PRESET_CHANNELS_V6,
          ...PRESET_CHANNELS_V7, ...PRESET_CHANNELS_V8, ...PRESET_CHANNELS_V9, ...PRESET_CHANNELS_V10, ...PRESET_CHANNELS_V11, ...PRESET_CHANNELS_V12, ...PRESET_CHANNELS_V13, ...PRESET_CHANNELS_V14, ...PRESET_CHANNELS_V15, ...PRESET_CHANNELS_V16]
          .filter(c => c.logo);
        if (prisma) {
          const doneLogos = await prisma.$queryRawUnsafe(
            "SELECT value FROM tv_meta WHERE key='preset_v14_logos'");
          if (!doneLogos.length) {
            for (const c of allPresets)
              await prisma.$executeRawUnsafe(
                "UPDATE tv_channels SET logo=$3 WHERE name=$1 AND url=$2 AND (logo IS NULL OR logo='')",
                c.name, c.url, c.logo);
            await prisma.$executeRawUnsafe(
              "INSERT INTO tv_meta(key,value) VALUES('preset_v14_logos','1') ON CONFLICT(key) DO NOTHING");
          }
        } else {
          const byKey = new Map(allPresets.map(c => [c.name + '\n' + c.url, c.logo]));
          for (const c of mem) if (!c.logo && byKey.has(c.name + '\n' + c.url)) c.logo = byKey.get(c.name + '\n' + c.url);
        }
        seedDone = true; seedFailures = 0;
      } catch (e) {
        console.error('tv seed:', e.message);
        seedFailures++;
        // 防堵定稿：失败指数退避封顶6小时，最多5次后长退避
        const delay = Math.min(6 * 3600000, 60000 * 2 ** Math.min(seedFailures - 1, 8));
        seedNextAt = Date.now() + (seedFailures >= 5 ? 6 * 3600000 : delay);
      }
    })().finally(() => { seeding = null; });
    return seeding;
  }

  function mount(app) {
    app.get('/tv', requireAuthPage, async (req, res) => {
      const lines = playLinesWithIp ? await playLinesWithIp().catch(() => []) : [];
      const lineBar = `<div class="btnrow region-panel" id="tvlinebar">
        <span class="qnow" id="tvlinenow">${lines.length ? `当前线路：${flagImg(lines[0].cc)}${esc(lines[0].country)}${lines[0].city ? ' · ' + esc(lines[0].city) : ''} · ${esc(lines[0].name)}${lines[0].ip ? ' · ' + esc(lines[0].ip) : ''}` : '<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路（无外部线路）</span>'}</span>
        ${lines.map((l, i) => `<button type="button" data-line="${esc(l.id)}" data-name="${esc(l.name)}" data-host="${esc(l.host)}" data-ip="${esc(l.ip)}" data-cc="${l.cc}" data-country="${esc(l.country)}" data-city="${esc(l.city || '')}" data-health="${l.health === false ? '0' : '1'}" class="qbtn${i === 0 ? ' on' : ''}" aria-pressed="${i === 0}" ${!l.host ? 'disabled' : ''}>${i === 0 ? '✓ ' : ''}${flagImg(l.cc)}${esc(l.name)}${!l.host ? '（待开通）' : l.health === false ? ' ⚠️连不上' : ''}</button>`).join('')}
        <button type="button" class="qbtn hostban" data-host-ban="1" aria-pressed="false">主机播放</button>
        </div>`;
      res.send(page('电视直播', `<div class="topbar"><div class="brand"><img class="logo" src="${LOGO}" alt="极速影音中心"><span>极速影音中心<small>离线下载 · 高清播放 · 电视直播</small></span><span class="nowplay" id="nowplay"><span id="nowplaytxt">正在播放</span><span class="eq"><i></i><i></i><i></i><i></i></span></span></div>
      <nav class="nav"><a href="/">回首页</a><a href="/logout">退出</a></nav></div>
      <div class="card tvcard">
        <div class="vwrap"><video id="player" controls playsinline style="max-height:60vh;margin-top:0"></video></div>
        ${cinemaBarHtml}
        <p id="now" style="font-weight:700;margin:8px 0 0">选一个频道开始播放</p>
        <p id="perr" style="color:#fda4af;margin:4px 0 0"></p>
        <label style="display:flex;gap:8px;align-items:center;margin-top:8px"><input type="checkbox" id="useProxy" checked style="margin:0"> <small>服务器代理转发（解决跨域/防盗链，费服务器流量；直连能播就关掉省流量）</small></label>
        ${lineBar}
      </div>
      <div class="card"><div class="sec"><span class="chip">📡</span>频道列表</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <input id="q" placeholder="搜索频道" style="flex:2;min-width:140px">
          <select id="grp" style="flex:1;min-width:110px;width:auto"><option value="">全部分组</option></select>
          <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="favOnly" style="margin:0"> 只看收藏</label>
        </div>
        <div id="list"><small>加载频道中…</small></div>
      </div>
      <div class="card"><div class="sec"><span class="chip">➕</span>加频道</div>
        <form id="addF"><input name="name" placeholder="频道名称" required>
        <input name="url" placeholder="直播地址 https://…/xxx.m3u8" required>
        <input name="group" placeholder="分组（可不填）">
        <button>添加频道</button></form>
        <h3 style="margin-top:20px">📥 导入播放列表</h3>
        <form id="impF"><input name="url" placeholder="m3u 列表地址 https://…/list.m3u（和下面文本二选一）">
        <textarea name="text" rows="4" placeholder="或把 m3u 文本粘贴到这里"></textarea>
        <button>导入频道</button> <small>重复地址自动跳过，最多导入 2000 个</small></form>
        <p id="out"></p>
      </div>
      <script src="https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js"></script>
      <script>${cinemaScript}</script>
      <script>
      const $=id=>document.getElementById(id);
      const escH=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
      let channels=[],hls=null,current=null;
      const proxyTok=${JSON.stringify(proxyToken())};
      let lineBase='',lineName='',lineId=''; // 主机不播放：只走外部线路，无线时直连
      const proxySrc=u=>lineBase+'/tv/proxy?u='+encodeURIComponent(u)+(proxyTok?'&t='+encodeURIComponent(proxyTok):'')+'&via='+encodeURIComponent(lineId);
      // 电视估算心跳（2027-01-02）：直连官方源数不到真字节，30秒报一次
      // 播放时长增量+画质，主控按码率估算；只报小数字不走流。
      (function(){var sid='tv'+Date.now().toString(36)+Math.random().toString(36).slice(2,10);
        var seq=0,acc=0,lastTick=Date.now(),lastSend=Date.now();
        function vid(){return document.getElementById('player');}
        function playing(){var v=vid();return !!(v&&current&&!v.paused&&!v.ended&&v.readyState>=2);}
        function send(force){if(acc<1)return;if(!force&&Date.now()-lastSend<30000)return;
          var v=vid();var h=(v&&v.videoHeight)||0;
          if(!h&&hls&&hls.levels&&hls.currentLevel>=0&&hls.levels[hls.currentLevel])h=hls.levels[hls.currentLevel].height||0;
          var body=JSON.stringify({sessionId:sid,seq:++seq,deltaSec:Math.round(acc*10)/10,height:h,quality:current?current.name:'',channelId:current?current.id:''});
          acc=0;lastSend=Date.now();
          try{fetch('/api/tv/estimate',{method:'POST',headers:{'Content-Type':'application/json'},body:body,keepalive:true}).catch(function(){});}catch(e){}}
        setInterval(function(){var now=Date.now();var dt=(now-lastTick)/1000;lastTick=now;
          if(playing())acc+=Math.min(dt,10);send(false);},5000);
        document.addEventListener('visibilitychange',function(){if(document.hidden)send(true);});
        window.addEventListener('pagehide',function(){send(true);});})();
      async function load(){
        const r=await fetch('/api/tv/channels');const j=await r.json().catch(()=>({}));
        channels=j.channels||[];
        const groups=[...new Set(channels.map(c=>c.group))];
        $('grp').innerHTML='<option value="">全部分组</option>'+groups.map(g=>'<option>'+escH(g)+'</option>').join('');
        render();
      }
      function render(){
        const q=$('q').value.trim().toLowerCase(),g=$('grp').value,fav=$('favOnly').checked;
        const rows=channels.filter(c=>(!q||c.name.toLowerCase().includes(q))&&(!g||c.group===g)&&(!fav||c.favorite));
        $('list').innerHTML=rows.map(c=>'<div class="row"><div style="flex:1;min-width:0">'
          +(c.logo?'<img src="'+escH(c.logo)+'" style="height:22px;vertical-align:middle;margin-right:6px" onerror="this.remove()">':'')
          +'<a href="#" data-play="'+escH(c.id)+'">'+escH(c.name)+'</a><br><small>'+escH(c.group)+'</small></div>'
          +'<span><button type="button" data-fav="'+escH(c.id)+'" title="收藏">'+(c.favorite?'⭐':'☆')+'</button> '
          +'<button type="button" data-del="'+escH(c.id)+'">删除</button></span></div>').join('')
          ||'<p><small>没有频道。在下面加一个，或导入 m3u 列表。</small></p>';
      }
      // 央视官方 CDN 对海外服务器 IP 有地区限制：经华盛顿服务器代理转发拉不到/极慢，
      // 播放器白屏；但清单/分片带 CORS 头，用户手机直连可播。故央视类频道默认直连，
      // 其余按勾选；任一方式失败/长时间不出画面，自动切换另一种方式重试一次。
      // 河北卫视官方源单档 4K 约 7.2Mbps、无低档变体，经华盛顿代理绕一圈
      // 高码率易卡音；清单/分片带 CORS 头（实测 ACAO:*），默认手机直连更快
      const preferDirect=c=>/myalicdn\\.com|myqcloud\\.com|hebtv\\.com/i.test(c.url);
      let playSeq=0;
      function play(c,mode,tried){
        current=c;const seq=++playSeq;
        if(!mode)mode=(preferDirect(c)||!lineBase)?'direct':($('useProxy').checked?'proxy':'direct');
        if(mode==='proxy'&&!lineBase){const pe=$('perr');if(pe){pe.textContent='⛔ 禁止主机播放，只接外部线路';pe.style.color='#f87171';pe.style.fontWeight='900';}mode='direct';} // 无外部线绝不落回主机 /tv/proxy
        tried=tried||[];
        $('perr').textContent='';
        $('now').textContent='▶️ '+c.name+'（'+c.group+'）加载中…'+(mode==='direct'?'（直连）':'（'+lineName+'线路代理）');
        const src=mode==='proxy'?proxySrc(c.url):c.url;
        const v=$('player');
        if(hls){hls.destroy();hls=null;}
        // 手机自动播放限制：清单拉得慢的源（央视）等 MANIFEST_PARSED 再 play()
        // 时点击手势已过期，有声自动播放被浏览器拦下，只剩白屏。先静音起播
        // （静音自动播放不拦），出画面后自动恢复声音；恢复失败提示点一下。
        v.muted=true;
        let started=false;
        const onPlaying=()=>{started=true;if(seq!==playSeq)return;
          $('now').textContent='▶️ 正在播放：'+c.name+(mode==='direct'?'（直连）':'');
          setTimeout(()=>{if(seq!==playSeq)return;v.muted=false;
            if(v.paused){v.muted=true;v.play().catch(()=>{});
              $('perr').textContent='🔇 已静音播放，点画面开声音';}},400);};
        v.addEventListener('playing',onPlaying,{once:true});
        const fallback=why=>{
          if(seq!==playSeq||started)return;
          const other=mode==='proxy'?'direct':'proxy';
          if(other==='proxy'&&!lineBase){$('perr').innerHTML='<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路</span>';return;}
          if(!tried.includes(other)){
            $('perr').textContent='⚠️ '+(mode==='proxy'?'服务器代理拉不到这个源（可能地区限制），自动改直连…':'直连拉不到，自动改服务器代理…');
            play(c,other,[...tried,mode]);
          }else{
            $('perr').textContent='❌ 播放失败：'+why+'。直连和代理都试过了，源可能已失效或地区限制，换个频道试试。';
          }
        };
        // 白屏看门狗：10 秒还没出画面就自动切换方式，不让用户对着白屏等
        setTimeout(()=>{if(seq===playSeq&&!started&&v.readyState<2)fallback('长时间不出画面');},10000);
        v.onerror=()=>fallback('浏览器解不了这个源（格式不支持或源失效）');
        if(v.canPlayType('application/vnd.apple.mpegurl')&&!window.Hls){
          v.src=src;v.play().catch(()=>{});
          v.addEventListener('loadedmetadata',()=>{if(seq===playSeq)$('now').textContent='▶️ 正在播放：'+c.name;},{once:true});
        }else if(window.Hls&&Hls.isSupported()){
          hls=new Hls({maxBufferLength:60,maxMaxBufferLength:120,backBufferLength:30,
            maxBufferSize:60*1000*1000,startFragPrefetch:true,
            capLevelToPlayerSize:true,
            abrEwmaDefaultEstimate:1500000,liveSyncDurationCount:4,
            liveMaxLatencyDurationCount:10,
            manifestLoadingTimeOut:10000,levelLoadingTimeOut:10000,
            fragLoadingTimeOut:15000,
            manifestLoadingMaxRetry:1,levelLoadingMaxRetry:1,fragLoadingMaxRetry:3});
          hls.loadSource(src);hls.attachMedia(v);
          hls.on(Hls.Events.MANIFEST_PARSED,()=>{v.play().catch(()=>{});});
          hls.on(Hls.Events.ERROR,(e,d)=>{
            if(!d.fatal)return;
            if(d.type===Hls.ErrorTypes.NETWORK_ERROR)fallback('拉不到直播流（'+(d.details||'网络错误')
              +(d.response&&d.response.code?' HTTP '+d.response.code:'')+'）');
            else if(d.type===Hls.ErrorTypes.MEDIA_ERROR){hls.recoverMediaError();}
            else fallback('直播源格式不支持（'+(d.details||'')+'）');
          });
        }else{$('perr').textContent='❌ 这个浏览器不支持 HLS 直播，换 Chrome/Edge/Safari 试试';}
      }
      $('list').addEventListener('click',async e=>{
        const p=e.target.closest('[data-play]');
        if(p){e.preventDefault();const c=channels.find(x=>x.id===p.dataset.play);if(c)play(c);return;}
        const f=e.target.closest('[data-fav]');
        if(f){await fetch('/api/tv/channels/'+encodeURIComponent(f.dataset.fav)+'/favorite',{method:'POST'});load();return;}
        const d=e.target.closest('[data-del]');
        if(d){const c=channels.find(x=>x.id===d.dataset.del);
          // 二次确认防误删（用户要求）：带频道名，确定才删，取消不删
          if(confirm('确定删除频道「'+(c?c.name:'这个频道')+'」吗？删了就没了。')){
            await fetch('/api/tv/channels/'+encodeURIComponent(d.dataset.del),{method:'DELETE'});load();}}
      });
      $('player').addEventListener('click',()=>{const v=$('player');
        if(v.muted){v.muted=false;$('perr').textContent='';}});
      // 四色圆点正在播放指示（与分享页同款：红橙绿紫，文字后面闪耀）
      (function(){const v=$('player'),np=$('nowplay'),npt=$('nowplaytxt');
        if(!v||!np)return;
        const npState=()=>{const playing=!v.paused&&!v.ended;
          np.classList.toggle('show',playing||!!current);
          np.classList.toggle('paused',!playing);
          if(npt)npt.textContent=playing?'正在播放':(v.ended?'播放结束':'已暂停');};
        ['play','playing','pause','ended','waiting'].forEach(ev=>v.addEventListener(ev,npState));
      })();
      ['q','grp','favOnly'].forEach(id=>$(id).addEventListener('input',render));
      $('useProxy').addEventListener('change',()=>{if(current)play(current);});
      $('addF').onsubmit=async e=>{e.preventDefault();const fd=new FormData(e.target);
        const r=await fetch('/api/tv/channels',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({name:fd.get('name'),url:fd.get('url'),group:fd.get('group')})});
        const j=await r.json().catch(()=>({}));
        $('out').textContent=j.ok?'✅ 频道已添加':'❌ '+(j.error||'添加失败');
        if(j.ok){e.target.reset();load();}};
      $('impF').onsubmit=async e=>{e.preventDefault();const fd=new FormData(e.target);
        $('out').textContent='导入中…';
        const r=await fetch('/api/tv/import',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({url:fd.get('url'),text:fd.get('text')})});
        const j=await r.json().catch(()=>({}));
        $('out').textContent=j.ok?('✅ 导入完成：新增 '+j.added+' 个频道（共解析 '+j.total+' 个，重复跳过）'):('❌ '+(j.error||'导入失败'));
        if(j.ok)load();};
      // 五区域线路选择（与分享页共用记住的选择 play-line）：代理转发走所选线路，
      // 切线路时正在播的频道自动用新线路重播；直连频道不受影响。
      // 切线路慢优化：手指碰到/悬停就预热该线路连接（DNS/TLS），点下去清单
      // 和分片不用从零握手；同线路不重播；立即给「正在切换」反馈。
      (function(){
        const bar=$('tvlinebar');if(!bar)return;
        const flag=cc=>cc?'<img src="https://flagcdn.com/w40/'+cc+'.png" alt="" style="width:20px;height:14px;object-fit:cover;border-radius:3px;vertical-align:-2px;margin-right:4px">':'<span style="margin-right:4px">🌐</span>';
        const warmed=new Map(),preconnected=new Set();
        const warm=(host,pingIt)=>{if(!host)return;
          if(!preconnected.has(host)){preconnected.add(host);
            try{const l=document.createElement('link');l.rel='preconnect';
              l.href='https://'+host;l.crossOrigin='anonymous';document.head.appendChild(l);}catch(e){}}
          if(!pingIt)return; // 悬停只预建连接，ping 只给碰到的那条，不抢直播带宽
          const now=Date.now();
          if(now-(warmed.get(host)||0)<60000)return;warmed.set(host,now);
          try{fetch('https://'+host+'/ping?warm=1',{mode:'no-cors',cache:'no-store',keepalive:true}).catch(()=>{});}catch(e){}};
        bar.addEventListener('pointerover',e=>{const b=e.target.closest('.qbtn');
          if(b)warm(b.dataset.host,false);},{passive:true});
        bar.addEventListener('pointerdown',e=>{const b=e.target.closest('.qbtn');
          if(b)warm(b.dataset.host,true);},{passive:true});
        const showHostBan=()=>{const ln=$('tvlinenow');if(ln)ln.innerHTML='<span class="hostban-msg">⛔ 禁止主机播放，只接外部线路</span>';const pe=$('perr');if(pe){pe.textContent='⛔ 禁止主机播放，只接外部线路';pe.style.color='#f87171';pe.style.fontWeight='900';}};
        const apply=(id,replay)=>{
          const b=bar.querySelector('[data-line="'+id+'"]');
          if(!b||b.disabled||!b.dataset.host||id==='was'||id==='local'||/本机|华盛顿源站/.test(b.dataset.name||'')){if(replay)showHostBan();return false;}
          if(replay&&id===lineId)return true;
          lineBase=b.dataset.host?'https://'+b.dataset.host:'';lineId=id;
          window.__lineBase=lineBase;window.__lineId=id;
          lineName=b.dataset.name||id;
          bar.querySelectorAll('.qbtn[data-line]').forEach(x=>{const on=x===b;
            x.classList.toggle('on',on);x.setAttribute('aria-pressed',on?'true':'false');
            x.classList.toggle('switching',on&&!!replay);
            x.innerHTML=(on?(replay?'⏳ ':'✓ '):'')+flag(x.dataset.cc)+escH(x.dataset.name||x.dataset.line)+(x.disabled?'（待开通）':x.dataset.health==='0'?' ⚠️连不上':'');});
          const ln=$('tvlinenow');
          if(ln)ln.innerHTML=(replay?'⏳ 正在切换到：':'当前线路：')+flag(b.dataset.cc)+escH(b.dataset.country)+(b.dataset.city?' · '+escH(b.dataset.city):'')+' · '+escH(lineName)+(b.dataset.ip?' · '+escH(b.dataset.ip):'');
          localStorage.setItem('play-line',id);
          if(window.__pingLineChanged)window.__pingLineChanged(id); // 延迟徽章立即对应新线路
          const clear=()=>{b.classList.remove('switching');
            b.innerHTML='✓ '+flag(b.dataset.cc)+escH(lineName)+(b.dataset.health==='0'?' ⚠️连不上':'');};
          if(replay&&current&&$('useProxy').checked&&!preferDirect(current)){
            warm(b.dataset.host,true);
            play(current,'proxy');
            $('player').addEventListener('playing',clear,{once:true});
            setTimeout(clear,10000);
          }else if(replay)clear();
          return true;
        };
        const saved=localStorage.getItem('play-line');
        // 记住的是旧本机/已剔除线路时改选第一条外部线，绝不回退本机播放
        if(!saved||!apply(saved,false)){
          const first=bar.querySelector('[data-line]:not([disabled])');
          if(first)apply(first.dataset.line,false);}
        bar.addEventListener('click',e=>{const b=e.target.closest('.qbtn');if(!b)return;
          if(b.dataset.hostBan){showHostBan();return;}
          if(!b.disabled)apply(b.dataset.line,true);});
      })();
      load();
      </script>`));
    });

    // 影视站新版电视台只读接口（2026-12-19）：共享密钥校验，返回频道+代理令牌；
    // 只读、不改旧版页面行为。密钥与即时触发/poster-store 同一把。
    app.get('/api/tv/channels-shared', async (req, res) => {
      if (!sharedKeyOk || !sharedKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
      try { await seedIfEmpty(); res.json({ ok: true, channels: await listChannels(), proxyToken: proxyToken() }); }
      catch (e) { res.status(500).json({ error: '频道读取失败：' + e.message }); }
    });
    // 影视站新版电视台收藏写回（2026-12-19 实时同步）：共享密钥校验，
    // 显式设 favorite 值（防两边同时点互相抵消）；旧版页面行为不动。
    app.post('/api/tv/channels-shared/:id/favorite', async (req, res) => {
      if (!sharedKeyOk || !sharedKeyOk(req)) return res.status(401).json({ error: '密钥不对' });
      try {
        const fav = !!(req.body && req.body.favorite);
        const prisma = getPrisma();
        if (!prisma) { const c = mem.find(c => c.id === req.params.id); if (!c) return res.status(404).json({ error: '频道不存在' }); c.favorite = fav; return res.json({ ok: true, favorite: fav }); }
        await ensureTable();
        const n = await prisma.$executeRawUnsafe('UPDATE tv_channels SET favorite=$2 WHERE id=$1', req.params.id, fav); bustChannelsCache();
        if (!Number(n)) return res.status(404).json({ error: '频道不存在' });
        res.json({ ok: true, favorite: fav });
      } catch (e) { res.status(500).json({ error: '收藏保存失败：' + e.message }); }
    });
    app.get('/api/tv/channels', requireAuthApi, async (req, res) => {
      try { await seedIfEmpty(); res.json({ ok: true, channels: await listChannels() }); }
      catch (e) { res.status(500).json({ error: '频道读取失败：' + e.message }); }
    });
    app.post('/api/tv/channels', requireAuthApi, async (req, res) => {
      try {
        const { name, url, group } = req.body || {};
        if (!name || !url) return res.status(400).json({ error: '频道名称和直播地址都要填' });
        await assertPublicUrl(url);
        const added = await addChannels([{ name, url: String(url).trim(), group: group || '未分组', logo: '' }]);
        res.json({ ok: true, added });
      } catch (e) { res.status(400).json({ error: e.message }); }
    });
    app.delete('/api/tv/channels/:id', requireAuthApi, async (req, res) => {
      const prisma = getPrisma();
      if (!prisma) { const i = mem.findIndex(c => c.id === req.params.id); if (i >= 0) mem.splice(i, 1); return res.json({ ok: true }); }
      await ensureTable();
      await prisma.$executeRawUnsafe('DELETE FROM tv_channels WHERE id=$1', req.params.id); bustChannelsCache();
      res.json({ ok: true });
    });
    app.post('/api/tv/channels/:id/favorite', requireAuthApi, async (req, res) => {
      const prisma = getPrisma();
      if (!prisma) { const c = mem.find(c => c.id === req.params.id); if (c) c.favorite = !c.favorite; return res.json({ ok: true }); }
      await ensureTable();
      await prisma.$executeRawUnsafe('UPDATE tv_channels SET favorite=NOT favorite WHERE id=$1', req.params.id); bustChannelsCache();
      res.json({ ok: true });
    });
    app.post('/api/tv/import', requireAuthApi, async (req, res) => {
      try {
        let text = String(req.body?.text || '').trim();
        if (!text && req.body?.url) {
          const { res: r } = await safeFetch(req.body.url);
          if (!r.ok) throw new Error('列表地址打开失败（HTTP ' + r.status + '）');
          text = (await r.text()).slice(0, 5 * 1024 * 1024);
        }
        if (!text) return res.status(400).json({ error: '填 m3u 列表地址，或粘贴 m3u 文本' });
        const list = parseM3u(text);
        if (!list.length) return res.status(400).json({ error: '没解析到频道，确认是 m3u 播放列表格式' });
        for (const c of list) { try { await assertPublicUrl(c.url); } catch { c.url = ''; } }
        const valid = list.filter(c => c.url);
        const added = await addChannels(valid);
        res.json({ ok: true, added, total: list.length });
      } catch (e) { res.status(400).json({ error: e.message }); }
    });

    // 代理转发：m3u8 清单改写分片地址，其余（ts/key 等）流式透传。
    // 登录 cookie 或页面发的短期令牌任一通过即可（跨区域域名时 cookie 带不过去）；
    // 带跨域头，hls.js 才能从区域域名拉清单/分片。
    const proxyAuth = (req, res, next) =>
      validProxyToken(req.query.t) ? next() : requireAuthApi(req, res, next);
    app.get('/tv/proxy', proxyAuth, async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Timing-Allow-Origin', '*'); // 详细统计实测连接速度（资源计时）
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
      try {
        const target = String(req.query.u || '');
        if (!target) return res.status(400).send('missing u');
        const extraHeaders = {};
        try {
          // 大爱官方 CDN 按 Referer 防盗链，代理补官网 Referer 才能取清单/分片
          if (new URL(target).hostname.endsWith('.wanfudaluye.com'))
            extraHeaders.Referer = 'https://www.daai.tv/';
        } catch {}
        const { res: up, finalUrl } = await safeFetch(target, {
          headers: { ...extraHeaders, ...(req.headers.range ? { Range: req.headers.range } : {}) },
          signal: AbortSignal.timeout(30000),
        });
        if (!up.ok && up.status !== 206)
          return res.status(502).send('直播源打开失败（HTTP ' + up.status + '），源可能已失效或防盗链');
        const ct = up.headers.get('content-type') || '';
        const isM3u8 = /mpegurl/i.test(ct) || /\.m3u8?(\?|$)/i.test(finalUrl);
        if (isM3u8) {
          const text = await up.text();
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.setHeader('Cache-Control', 'no-cache');
          const tok = (validProxyToken(req.query.t) ? '&t=' + encodeURIComponent(req.query.t) : '')
            + (req.query.via ? '&via=' + encodeURIComponent(req.query.via) : ''); // 线路标记随分片走，流量识别不丢
          return res.send(rewriteM3u8(text, finalUrl, '/tv/proxy?u=').replace(/(\/tv\/proxy\?u=[^"'\s]+)/g, '$1' + tok));
        }
        res.status(up.status);
        res.setHeader('Content-Type', ct || 'application/octet-stream');
        // 直播分片文件名唯一、内容不变：允许浏览器/线路网关短缓存，
        // 切台切回来/重试不用重拉；清单仍 no-cache 不受影响。
        // X-Accel-Buffering:no 让 IDX 等外部线路网关别攒包，边到边送。
        res.setHeader('Cache-Control', 'public, max-age=120, immutable');
        res.setHeader('X-Accel-Buffering', 'no');
        try { res.socket?.setNoDelay(true); } catch {}
        for (const h of ['content-length', 'content-range', 'accept-ranges']) {
          const v = up.headers.get(h); if (v) res.setHeader(h, v);
        }
        const reader = up.body.getReader();
        req.on('close', () => reader.cancel().catch(() => {}));
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(Buffer.from(value))) await new Promise(r => res.once('drain', r));
        }
        res.end();
      } catch (e) {
        if (!res.headersSent) res.status(502).send('代理转发失败：' + e.message);
        else res.end();
      }
    });
  }

  return { mount, seedIfEmpty, parseM3u, rewriteM3u8, assertPublicUrl };
};
