<#--
  Yoda HTML email layout: a gray page, a white 560 px card with a navy header (the "Y" tile drawn with table cells
  and text, so it shows even when a mail client blocks images), the message, and a footer. Inline styles only:
  many mail clients drop style elements. Every text pair is AA.
  emailLayout: the body of every Keycloak email (base pages call it with no parameters).
  button: a primary call-to-action button, then the plain link for clients that cannot show it.
-->
<#macro emailLayout>
<!DOCTYPE html>
<html lang="${locale.language}" dir="${(ltr)?then('ltr','rtl')}">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${msg("yodaEmailBrand")}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F6F9;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F4F6F9;">
  <tr>
    <td align="center" style="padding:24px 12px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #D8DEE7;border-radius:12px;border-collapse:separate;overflow:hidden;">
        <tr>
          <td style="background-color:#0B2545;padding:18px 28px;border-radius:12px 12px 0 0;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td width="36" height="36" align="center" valign="middle" style="width:36px;height:36px;background-color:#1F5FBF;border-radius:8px;color:#FFFFFF;font-family:Arial,Helvetica,sans-serif;font-size:20px;font-weight:bold;line-height:36px;">Y</td>
                <td style="padding-left:12px;font-family:'IBM Plex Sans Thai','IBM Plex Sans','Leelawadee UI',Tahoma,Arial,sans-serif;">
                  <div style="color:#FFFFFF;font-size:18px;font-weight:600;line-height:1.2;">${msg("yodaEmailProduct")}</div>
                  <div style="color:#C3D0E2;font-size:13px;line-height:1.4;">${msg("yodaEmailProductSub")}</div>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 28px 8px;font-family:'IBM Plex Sans Thai','IBM Plex Sans','Leelawadee UI',Tahoma,Arial,sans-serif;font-size:15px;line-height:1.65;color:#1A2433;">
            <#nested>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 28px 24px;font-family:'IBM Plex Sans Thai','IBM Plex Sans','Leelawadee UI',Tahoma,Arial,sans-serif;font-size:12px;line-height:1.6;color:#556275;border-top:1px solid #D8DEE7;">
            ${msg("yodaEmailFooter")}
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>
</#macro>

<#macro button href label>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0;">
  <tr>
    <td style="background-color:#1F5FBF;border-radius:6px;">
      <a href="${href}" target="_blank" style="display:inline-block;padding:12px 24px;font-family:'IBM Plex Sans Thai','IBM Plex Sans','Leelawadee UI',Tahoma,Arial,sans-serif;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:6px;">${label}</a>
    </td>
  </tr>
</table>
<p style="margin:0 0 16px;font-size:13px;color:#556275;">${msg("yodaEmailLinkFallback")}<br><a href="${href}" style="color:#1F5FBF;word-break:break-all;">${href}</a></p>
</#macro>

<#macro p><p style="margin:0 0 16px;"><#nested></p></#macro>
<#macro muted><p style="margin:0 0 16px;font-size:13px;color:#556275;"><#nested></p></#macro>
<#macro title><h1 style="margin:0 0 16px;font-size:20px;line-height:1.4;font-weight:600;color:#0B2545;"><#nested></h1></#macro>
