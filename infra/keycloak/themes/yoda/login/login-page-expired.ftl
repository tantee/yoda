<#import "template.ftl" as layout>
<#-- "This page has expired" (base login-page-expired.ftl): two plain choices instead of two "click here" links. -->
<@layout.registrationLayout icon="clock"; section>
    <#if section = "header">
        ${msg("pageExpiredTitle")}
    <#elseif section = "form">
        <p id="instruction1" class="yoda-lead">${msg("yodaPageExpiredLead")}</p>
        <div id="kc-form-buttons" class="yoda-stack">
            <a id="loginContinueLink" class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}" href="${url.loginAction}">${msg("yodaPageExpiredContinue")}</a>
            <a id="loginRestartLink" class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonBlockClass!}" href="${url.loginRestartFlowUrl}">${msg("yodaPageExpiredRestart")}</a>
        </div>
    </#if>
</@layout.registrationLayout>
