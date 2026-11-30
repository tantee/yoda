<#import "footer.ftl" as loginFooter>
<#--
  Yoda login layout (docs/design/keycloak-theme.md): a navy brand panel (mark, product name, tagline) and a white
  card with the form. Every login page renders inside this macro; the sections ("header", "show-username", "form",
  "socialProviders", "info") are the ones Keycloak's base pages fill, so a page Yoda does not override still gets
  the layout, the fonts and the class names from theme.properties.

  Yoda's own parameters (base pages never pass them, so they keep the defaults):
  - fun: the page may show the fun touches (docs/design/jedi-touch.md). Only the sign-in page passes true; status
    and error pages never do. Even then they show only when the theme property funMode is true (the server's
    YODA_LOGIN_FUN_MODE) and the realm attribute yoda.funMode is not "false" (core copies the portal's switch).
  - icon: a status icon above the title (info, success, warning, error, mail, clock, logout, shield, phone).

  The brand: Yoda's mark and name, unless the realm's HTML display name was changed from Yoda's own (core sets one
  with the class "yoda-dn"): then that HTML (a hospital's logo and name) shows above Yoda's name as a co-brand.
-->
<#assign yodaFunAllowed = (properties.funMode!'false')?trim == 'true' && ((realm.attributes['yoda.funMode'])!'true') != 'false'>
<#assign yodaRev = (properties.themeRev!'dev')?replace('[^A-Za-z0-9._-]', '', 'r')>
<#assign yodaOrgHtml = (realm.displayNameHtml)!''>
<#-- Keycloak falls back to the realm name when no HTML display name is set. -->
<#assign yodaCoBrand = yodaOrgHtml?has_content && yodaOrgHtml != realm.name && !yodaOrgHtml?contains('yoda-dn')>
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false fun=false icon="">
<#assign yodaFun = fun && yodaFunAllowed>
<!DOCTYPE html>
<html class="${properties.kcHtmlClass!}" lang="${(locale.currentLanguageTag)!'th'}" dir="${((locale.rtl)!false)?then('rtl','ltr')}">

<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="robots" content="noindex, nofollow">
    <#if properties.meta?has_content>
        <#list properties.meta?split(' ') as meta>
            <meta name="${meta?split('==')[0]}" content="${meta?split('==')[1]}"/>
        </#list>
    </#if>
    <meta name="color-scheme" content="light">
    <meta name="theme-color" content="#0B2545">
    <title>${msg("yodaPageTitle")}</title>
    <link rel="icon" type="image/svg+xml" href="${url.resourcesPath}/img/favicon.svg?v=${yodaRev}" />
    <link rel="preload" href="${url.resourcesPath}/fonts/ibm-plex-sans-thai-thai-400-normal.woff2" as="font" type="font/woff2" crossorigin />
    <#if properties.stylesCommon?has_content>
        <#list properties.stylesCommon?split(' ') as style>
            <link href="${url.resourcesCommonPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.styles?has_content>
        <#list properties.styles?split(' ') as style>
            <link href="${url.resourcesPath}/${style}?v=${yodaRev}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.scripts?has_content>
        <#list properties.scripts?split(' ') as script>
            <script src="${url.resourcesPath}/${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="importmap">
        {
            "imports": {
                "rfc4648": "${url.resourcesCommonPath}/vendor/rfc4648/rfc4648.js"
            }
        }
    </script>
    <#if scripts??>
        <#list scripts as script>
            <script src="${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="module">
        import { startSessionPolling } from "${url.resourcesPath}/js/authChecker.js";

        startSessionPolling(
          "${url.ssoLoginInOtherTabsUrl?no_esc}"
        );
    </script>
</head>

<body class="${properties.kcBodyClass!}<#if yodaFun> yoda-fun</#if><#if icon?has_content> yoda-status</#if><#if bodyClass?has_content> ${bodyClass}</#if>">
<a class="yoda-skip" href="#kc-page-title">${msg("yodaSkipToForm")}</a>
<div class="${properties.kcLoginClass!}">
    <header id="kc-header" class="${properties.kcHeaderClass!}">
        <div class="yoda-brand__sky" aria-hidden="true"></div>
        <#if yodaCoBrand>
            <div id="yoda-org" class="yoda-brand__org">${kcSanitize(yodaOrgHtml)?no_esc}</div>
        </#if>
        <div id="kc-header-wrapper" class="${properties.kcHeaderWrapperClass!}">
            <img class="yoda-mark" src="${url.resourcesPath}/img/<#if yodaFun>mark-fun<#else>mark</#if>.svg?v=${yodaRev}" alt="" width="48" height="48" />
            <div class="yoda-brand__text">
                <p class="yoda-brand__name">${msg("yodaProductName")}</p>
                <p class="yoda-brand__sub">${msg("yodaProductSub")}</p>
            </div>
        </div>
        <p id="yoda-tagline" class="yoda-brand__tagline">${msg("yodaTagline")}</p>
        <#if yodaFun><p id="yoda-wisdom" class="yoda-brand__wisdom">${msg("yodaWisdom")}</p></#if>
    </header>

    <main class="yoda-main">
      <div class="${properties.kcFormCardClass!}">
        <header class="${properties.kcFormHeaderClass!}">
            <#if realm.internationalizationEnabled && locale.supported?size gt 1>
                <nav id="kc-locale" class="${properties.kcLocaleMainClass!}" aria-label="${msg("languages")}">
                    <ul class="${properties.kcLocaleListClass!}">
                        <#list locale.supported as l>
                            <li class="${properties.kcLocaleListItemClass!}">
                                <a class="${properties.kcLocaleItemClass!}" href="${l.url}" lang="${l.languageTag}" hreflang="${l.languageTag}"<#if l.languageTag == locale.currentLanguageTag> aria-current="true"</#if>>${l.label}</a>
                            </li>
                        </#list>
                    </ul>
                </nav>
            </#if>
            <#if icon?has_content>
                <span class="yoda-status-icon yoda-status-icon--${icon}" aria-hidden="true"><span class="yoda-icon yoda-icon--${icon}"></span></span>
            </#if>
            <h1 id="kc-page-title" tabindex="-1"><#nested "header"></h1>
            <#if auth?has_content && auth.showUsername() && !auth.showResetCredentials()>
                <#nested "show-username">
                <div id="kc-username" class="yoda-username">
                    <span class="yoda-username__who"><span class="yoda-icon yoda-icon--account" aria-hidden="true"></span><span id="kc-attempted-username">${auth.attemptedUsername}</span></span>
                    <a id="reset-login" href="${url.loginRestartFlowUrl}">${msg("restartLoginTooltip")}</a>
                </div>
            </#if>
            <#if displayRequiredFields>
                <p class="yoda-required"><span class="required" aria-hidden="true">*</span> ${msg("requiredFields")}</p>
            </#if>
        </header>

        <div id="kc-content">
          <div id="kc-content-wrapper">
            <#-- App-initiated actions should not see warning messages about the need to complete the action during login. -->
            <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
                <div class="${properties.kcAlertClass!} yoda-alert--${message.type}" role="<#if message.type = 'error'>alert<#else>status</#if>">
                    <#if message.type = 'success'><span class="${properties.kcFeedbackSuccessIcon!}" aria-hidden="true"></span></#if>
                    <#if message.type = 'warning'><span class="${properties.kcFeedbackWarningIcon!}" aria-hidden="true"></span></#if>
                    <#if message.type = 'error'><span class="${properties.kcFeedbackErrorIcon!}" aria-hidden="true"></span></#if>
                    <#if message.type = 'info'><span class="${properties.kcFeedbackInfoIcon!}" aria-hidden="true"></span></#if>
                    <span class="${properties.kcAlertTitleClass!}">${kcSanitize(message.summary)?no_esc}</span>
                </div>
            </#if>

            <#nested "form">

            <#if auth?has_content && auth.showTryAnotherWayLink()>
                <form id="kc-select-try-another-way-form" action="${url.loginAction}" method="post">
                    <div class="${properties.kcFormGroupClass!}">
                        <input type="hidden" name="tryAnotherWay" value="on"/>
                        <button type="submit" id="try-another-way" class="yoda-link-btn">${msg("doTryAnotherWay")}</button>
                    </div>
                </form>
            </#if>

            <#nested "socialProviders">

            <#if displayInfo>
                <div id="kc-info" class="${properties.kcSignUpClass!}">
                    <div id="kc-info-wrapper" class="${properties.kcInfoAreaWrapperClass!}">
                        <#nested "info">
                    </div>
                </div>
            </#if>
          </div>
        </div>

        <@loginFooter.content/>
      </div>
      <p class="yoda-foot">${msg("yodaFooter")}</p>
    </main>
</div>
</body>
</html>
</#macro>
