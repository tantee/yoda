<#import "template.ftl" as layout>
<#-- Forgot password (base login-reset-password.ftl): what happens first, then the field, the button, and the way back. -->
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username') icon="mail"; section>
    <#if section = "header">
        ${msg("emailForgotTitle")}
    <#elseif section = "form">
        <p class="yoda-lead"><#if realm.duplicateEmailsAllowed>${msg("emailInstructionUsername")}<#else>${msg("emailInstruction")}</#if></p>
        <form id="kc-reset-password-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
            <div class="${properties.kcFormGroupClass!}">
                <label for="username" class="${properties.kcLabelClass!}"><#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if></label>
                <input type="text" id="username" name="username" class="${properties.kcInputClass!}" autofocus autocomplete="username" value="${(auth.attemptedUsername!'')}"
                       aria-invalid="<#if messagesPerField.existsError('username')>true</#if>" <#if messagesPerField.existsError('username')>aria-describedby="input-error-username"</#if> dir="ltr"/>
                <#if messagesPerField.existsError('username')>
                    <span id="input-error-username" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('username'))?no_esc}
                    </span>
                </#if>
            </div>
            <div id="kc-form-buttons" class="${properties.kcFormGroupClass!}">
                <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" type="submit">${msg("yodaResetSubmit")}</button>
            </div>
        </form>
        <p class="yoda-back"><a href="${url.loginUrl}"><span class="yoda-icon yoda-icon--back" aria-hidden="true"></span>${msg("yodaBackToSignIn")}</a></p>
    </#if>
</@layout.registrationLayout>
