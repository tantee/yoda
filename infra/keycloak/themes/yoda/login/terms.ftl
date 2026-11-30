<#import "template.ftl" as layout>
<#-- Terms and conditions (base terms.ftl), when the realm turns the required action on. The text is the message
     termsText: Yoda's default in messages_*.properties, or the realm's own (Realm settings → Localization →
     Realm overrides, key termsText). -->
<@layout.registrationLayout displayMessage=false icon="info"; section>
    <#if section = "header">
        ${msg("termsTitle")}
    <#elseif section = "form">
    <div id="kc-terms-text" class="yoda-terms" tabindex="0" role="region" aria-labelledby="kc-page-title">
        ${kcSanitize(msg("termsText"))?no_esc}
    </div>
    <form class="yoda-buttons" id="kc-form-buttons" action="${url.loginAction}" method="POST">
        <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonLargeClass!}" name="accept" id="kc-accept" type="submit" value="true">${msg("doAccept")}</button>
        <button class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonLargeClass!}" name="cancel" id="kc-decline" type="submit" value="true">${msg("doDecline")}</button>
    </form>
    </#if>
</@layout.registrationLayout>
