<#import "template.ftl" as layout>
<#-- Verify email (base login-verify-email.ftl): where the link went, and how to get another. -->
<@layout.registrationLayout icon="mail"; section>
    <#if section = "header">
        ${msg("emailVerifyTitle")}
    <#elseif section = "form">
        <p class="yoda-lead">
            <#if verifyEmail??>
                ${msg("yodaVerifyEmailSent", verifyEmail)}
            <#else>
                ${msg("yodaVerifyEmailSent", user.email)}
            </#if>
        </p>
        <p class="yoda-muted">${msg("yodaVerifyEmailHint")}</p>
        <#if isAppInitiatedAction??>
            <form id="kc-verify-email-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
                <div id="kc-form-buttons" class="${properties.kcFormButtonsClass!}">
                    <#if verifyEmail??>
                        <button class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonLargeClass!}" type="submit">${msg("emailVerifyResend")}</button>
                    <#else>
                        <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonLargeClass!}" type="submit">${msg("emailVerifySend")}</button>
                    </#if>
                    <button class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonLargeClass!}" type="submit" name="cancel-aia" value="true" formnovalidate>${msg("doCancel")}</button>
                </div>
            </form>
        <#else>
            <div id="kc-form-buttons" class="${properties.kcFormButtonsClass!}">
                <a class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonBlockClass!}" href="${url.loginAction}">${msg("yodaVerifyEmailResend")}</a>
            </div>
        </#if>
    </#if>
</@layout.registrationLayout>
