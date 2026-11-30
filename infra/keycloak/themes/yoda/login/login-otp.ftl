<#import "template.ftl" as layout>
<#-- One-time code from the authenticator app (base login-otp.ftl): a short explanation, the device choice when the
     account has more than one, a numeric code field. -->
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('totp') icon="phone"; section>
    <#if section="header">
        ${msg("yodaOtpTitle")}
    <#elseif section="form">
        <p class="yoda-lead">${msg("yodaOtpLead")}</p>
        <form id="kc-otp-login-form" class="${properties.kcFormClass!}" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
            <#if otpLogin.userOtpCredentials?size gt 1>
                <fieldset class="yoda-fieldset">
                    <legend class="${properties.kcLabelClass!}">${msg("yodaOtpDevice")}</legend>
                    <div class="yoda-devices">
                        <#list otpLogin.userOtpCredentials as otpCredential>
                            <input id="kc-otp-credential-${otpCredential?index}" class="${properties.kcLoginOTPListInputClass!}" type="radio" name="selectedCredentialId" value="${otpCredential.id}" <#if otpCredential.id == otpLogin.selectedCredentialId>checked="checked"</#if>>
                            <label for="kc-otp-credential-${otpCredential?index}" class="${properties.kcLoginOTPListClass!}">
                                <span class="${properties.kcLoginOTPListItemIconClass!}" aria-hidden="true"></span>
                                <span class="${properties.kcLoginOTPListItemTitleClass!}">${otpCredential.userLabel}</span>
                            </label>
                        </#list>
                    </div>
                </fieldset>
            </#if>

            <div class="${properties.kcFormGroupClass!}">
                <label for="otp" class="${properties.kcLabelClass!}">${msg("yodaOtpCode")}</label>
                <input id="otp" name="otp" autocomplete="one-time-code" type="text" inputmode="numeric" maxlength="12"
                       class="${properties.kcInputClass!} yoda-input--code" autofocus
                       aria-describedby="otp-help<#if messagesPerField.existsError('totp')> input-error-otp-code</#if>"
                       aria-invalid="<#if messagesPerField.existsError('totp')>true</#if>" dir="ltr" />
                <span id="otp-help" class="${properties.kcInputHelperTextAfterClass!}">${msg("yodaOtpHelp")}</span>
                <#if messagesPerField.existsError('totp')>
                    <span id="input-error-otp-code" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('totp'))?no_esc}
                    </span>
                </#if>
            </div>

            <div id="kc-form-buttons" class="${properties.kcFormGroupClass!}">
                <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" name="login" id="kc-login" type="submit">${msg("yodaOtpSubmit")}</button>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
