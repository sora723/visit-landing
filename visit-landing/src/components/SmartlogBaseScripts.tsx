import { resolveSmartlogIds } from "@/lib/smartlog";

type Props = {
  account?: string | null;
  server?: string | null;
};

/**
 * Smartlog 메인 — 콘솔 제공 공식 스니펫을 초기 HTML에 그대로 출력.
 * (설치확인이 문자열/마크업 일치로 보는 경우가 있어 React 속성 변환을 피함)
 * SSR innerHTML 의 script 는 문서 파싱 시 실행됨.
 */
export function SmartlogBaseScripts({ account, server }: Props) {
  const ids = resolveSmartlogIds(account, server);
  if (!ids) return null;

  const html = [
    "<!-- Smartlog -->",
    '<script type="text/javascript">',
    `var hpt_info={'_account':'${ids.account}', '_server':'${ids.server}'};`,
    "</script>",
    '<script language="javascript" src="//cdn.smlog.co.kr/core/smart_renew.js" charset="utf-8"></script>',
    "<!-- 스마트로그 광고 스크립트 끝 / 지우지 마세요. -->",
    `<noscript><img src="//${ids.server}.smlog.co.kr/smart_bda?_account=${ids.accountNumeric}" style="display:none;width:0;height:0;" border="0"/></noscript>`,
  ].join("\n");

  return (
    <div
      suppressHydrationWarning
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
