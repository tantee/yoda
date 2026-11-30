<#import "template.ftl" as layout>
<#import "password-commons.ftl" as passwordCommons>
<#-- Setting up the authenticator app (base login-config-totp.ftl): three numbered steps (install an app, scan the QR
     code or type the key, enter the first code), the same field names and ids as base, so Keycloak's flow and its
     tests work unchanged. -->
<@layout.registrationLayout displayRequiredFields=false displayMessage=!messagesPerField.existsError('totp','userLabel') icon="shield"; section>

    <#if section = "header">
        ${msg("yodaTotpTitle")}
    <#elseif section = "form">
        <p class="yoda-lead">${msg("yodaTotpLead")}</p>
        <ol id="kc-totp-settings" class="yoda-steps">
            <li class="yoda-step">
                <p class="yoda-step__title">${msg("yodaTotpStep1")}</p>
                <ul id="kc-totp-supported-apps" class="yoda-apps">
                    <#list totp.supportedApplications as app>
                        <li>${msg(app)}</li>
                    </#list>
                </ul>
            </li>

            <#if mode?? && mode = "manual">
                <li class="yoda-step">
                    <p class="yoda-step__title">${msg("yodaTotpStep2Manual")}</p>
                    <p class="yoda-secret"><span id="kc-totp-secret-key" dir="ltr">${totp.totpSecretEncoded}</span></p>
                    <ul class="yoda-totp-policy">
                        <li id="kc-totp-type">${msg("loginTotpType")}: ${msg("loginTotp." + totp.policy.type)}</li>
                        <li id="kc-totp-algorithm">${msg("loginTotpAlgorithm")}: ${totp.policy.getAlgorithmKey()}</li>
                        <li id="kc-totp-digits">${msg("loginTotpDigits")}: ${totp.policy.digits}</li>
                        <#if totp.policy.type = "totp">
                            <li id="kc-totp-period">${msg("loginTotpInterval")}: ${totp.policy.period}</li>
                        <#elseif totp.policy.type = "hotp">
                            <li id="kc-totp-counter">${msg("loginTotpCounter")}: ${totp.policy.initialCounter}</li>
                        </#if>
                    </ul>
                    <p><a href="${totp.qrUrl}" id="mode-barcode">${msg("yodaTotpScanInstead")}</a></p>
                </li>
            <#else>
                <li class="yoda-step">
                    <p class="yoda-step__title">${msg("yodaTotpStep2")}</p>
                    <div class="yoda-qr">
                        <img id="kc-totp-secret-qr-code" src="data:image/png;base64, ${totp.totpSecretQrCode}" alt="${msg("yodaTotpQrAlt")}" width="180" height="180">
                    </div>
                    <p><a href="${totp.manualUrl}" id="mode-manual">${msg("yodaTotpTypeInstead")}</a></p>
                </li>
            </#if>
            <li class="yoda-step">
                <p class="yoda-step__title">${msg("yodaTotpStep3")}</p>

                <form action="${url.loginAction}" class="${properties.kcFormClass!}" id="kc-totp-settings-form" method="post">
                    <div class="${properties.kcFormGroupClass!}">
                        <label for="totp" class="${properties.kcLabelClass!}">${msg("yodaOtpCode")} <span class="required" aria-hidden="true">*</span></label>
                        <input type="text" id="totp" name="totp" autocomplete="one-time-code" class="${properties.kcInputClass!} yoda-input--code"
                               inputmode="numeric" maxlength="12" required dir="ltr"
                               aria-invalid="<#if messagesPerField.existsError('totp')>true</#if>"
                               <#if messagesPerField.existsError('totp')>aria-describedby="input-error-otp-code"</#if> />
                        <#if messagesPerField.existsError('totp')>
                            <span id="input-error-otp-code" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                                ${kcSanitize(messagesPerField.get('totp'))?no_esc}
                            </span>
                        </#if>
                        <input type="hidden" id="totpSecret" name="totpSecret" value="${totp.totpSecret}" />
                        <#if mode??><input type="hidden" id="mode" name="mode" value="${mode}"/></#if>
                    </div>

                    <div class="${properties.kcFormGroupClass!}">
                        <label for="userLabel" class="${properties.kcLabelClass!}">${msg("loginTotpDeviceName")}<#if totp.otpCredentials?size gte 1> <span class="required" aria-hidden="true">*</span></#if></label>
                        <input type="text" class="${properties.kcInputClass!}" id="userLabel" name="userLabel" autocomplete="off"
                               aria-describedby="userLabel-help<#if messagesPerField.existsError('userLabel')> input-error-otp-label</#if>"
                               aria-invalid="<#if messagesPerField.existsError('userLabel')>true</#if>" <#if totp.otpCredentials?size gte 1>required</#if> />
                        <span id="userLabel-help" class="${properties.kcInputHelperTextAfterClass!}">${msg("yodaTotpDeviceHelp")}</span>
                        <#if messagesPerField.existsError('userLabel')>
                            <span id="input-error-otp-label" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                                ${kcSanitize(messagesPerField.get('userLabel'))?no_esc}
                            </span>
                        </#if>
                    </div>

                    <div class="${properties.kcFormGroupClass!}">
                        <@passwordCommons.logoutOtherSessions/>
                    </div>

                    <div id="kc-form-buttons" class="${properties.kcFormButtonsClass!}">
                        <#if isAppInitiatedAction??>
                            <button type="submit" class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonLargeClass!}" id="saveTOTPBtn">${msg("yodaTotpSave")}</button>
                            <button type="submit" class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonLargeClass!}" id="cancelTOTPBtn" name="cancel-aia" value="true" formnovalidate>${msg("doCancel")}</button>
                        <#else>
                            <button type="submit" class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" id="saveTOTPBtn">${msg("yodaTotpSave")}</button>
                        </#if>
                    </div>
                </form>
            </li>
        </ol>
    </#if>
</@layout.registrationLayout>
